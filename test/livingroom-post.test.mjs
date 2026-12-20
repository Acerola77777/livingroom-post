import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, symlink, utimes } from 'node:fs/promises';

import { parseIni } from '../lib/ini.mjs';
import { loadConfig } from '../lib/config.mjs';
import { parseEnvelopePriority, matchAuthorBySuffix, matchesIgnorePattern } from '../lib/matcher.mjs';
import { parseQuietHours, isInQuietHours, checkRateLimit, pruneSentTimestamps, computeNextUnblockDelayMs, MonotonicRateGuard } from '../lib/quiet.mjs';
import { atomicWriteFile, getMemberStatePath, loadMemberState } from '../lib/state.mjs';
import {
  MemberLockConflictError,
  getMemberLockPath,
  tokenizeCommandLine,
  evaluateMemberPostmanArgs,
  matchesMemberPostmanCommandLine,
  inspectMemberLock,
  acquireMemberLock,
  acquireMemberLocks,
} from '../lib/lock.mjs';
import { createAdapterRegistry, deliverToDsh } from '../lib/adapters.mjs';
import {
  walkRoomFiles,
  checkFileStability,
  ensureMemberBaseline,
  processTargetBatch,
  SlidingBatchDebouncer,
  selectTargetMembers,
  runWatchOnce,
  runWatchForever,
  inspectStatus,
} from '../lib/engine.mjs';

async function makeTempEnv() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'livingroom-post-test-'));
  const roomDir = path.join(root, 'LivingRoom');
  const scriptDir = path.join(roomDir, 'packages', 'livingroom-post');
  const dshDir = path.join(root, 'dsh-companion-mock');
  await mkdir(path.join(roomDir, '2026-12', '2026-12-03'), { recursive: true });
  await mkdir(scriptDir, { recursive: true });
  await mkdir(dshDir, { recursive: true });
  return {
    root,
    roomDir,
    scriptDir,
    dshDir,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function buildIni({
  roomDirLine = 'room_dir = ../..',
  dshDir = '',
  dshSessionId = 'sess-sisi-001',
  graceSeconds = 0.08,
  quietHours = '23:00-08:00',
  maxPerHour = 6,
  maxPerDay = 20,
  baselineOnStart = true,
  backlogReport = 'filenames',
  fallbackPollSeconds = 0,
  extraMembers = '',
} = {}) {
  return `; test config
[general]
enabled = true
${roomDirLine}
baseline_on_start = ${baselineOnStart}
grace_seconds = ${graceSeconds}
quiet_hours = ${quietHours}
urgent_prefix = urgent-
pause_file = PAUSE_WATCHER
max_per_hour = ${maxPerHour}
max_per_day = ${maxPerDay}
backlog_report = ${backlogReport}
ignore_patterns = *.tmp,*.bak,~$*,*.log,*.json,*.ini
fallback_poll_seconds = ${fallbackPollSeconds}

[member.nana]
client = AGY
suffix = -nana.md

[member.sisi]
client = DSH
suffix = -sisi.md
dsh_companion_dir = ${dshDir}
dsh_session_id = ${dshSessionId}
${extraMembers}
`;
}

test('1. INI 解析支持 BOM、注释、引号与语法行号报错', () => {
  const text = `\uFEFF; 顶部注释
[general]
enabled = true ; 行尾分号注释
note = "保留 ; 引号里的分号" # 井号注释
room_dir = ../..
`;
  const parsed = parseIni(text);
  assert.equal(parsed.general.enabled, 'true');
  assert.equal(parsed.general.note, '保留 ; 引号里的分号');
  assert.equal(parsed.general.room_dir, '../..');

  assert.throws(() => parseIni('[general]\nbad_line_without_equals\n'), /第 2 行/);
});

test('2. 脚本目录缺失 livingroom-post.ini 时强制拒绝启动（ENOENT_INI）', async () => {
  const env = await makeTempEnv();
  try {
    assert.throws(
      () => loadConfig({ scriptDir: env.scriptDir }),
      (err) => err.code === 'ENOENT_INI' && err.message.includes('livingroom-post.ini')
    );
  } finally {
    await env.cleanup();
  }
});

test('3. 方案 A 路径解析：默认等于 scriptDir，相对路径强制相对 scriptDir（不受 cwd 影响），.post-state 落 scriptDir', async () => {
  const env = await makeTempEnv();
  try {
    // 3a: 不写 room_dir -> 默认 scriptDir，且真实扫描信件绝不能把整个根目录屏蔽掉
    await writeFile(path.join(env.scriptDir, 'livingroom-post.ini'), buildIni({ roomDirLine: '; room_dir =' }), 'utf8');
    await writeFile(path.join(env.scriptDir, 'root-note-nana.md'), '> 状态：需要看\n根目录信件', 'utf8');
    const cfgDefault = loadConfig({ scriptDir: env.scriptDir });
    assert.equal(cfgDefault.general.roomDir, path.resolve(env.scriptDir));
    assert.equal(cfgDefault.stateDir, path.join(path.resolve(env.scriptDir), '.post-state'));
    const defaultFiles = await walkRoomFiles(cfgDefault);
    assert.equal(defaultFiles.length, 1);
    assert.equal(defaultFiles[0].relPath, 'root-note-nana.md');

    // 3b: 写 room_dir = ../.. -> 解析到 LivingRoom，且 .post-state 仍在 scriptDir
    await writeFile(path.join(env.scriptDir, 'livingroom-post.ini'), buildIni({ roomDirLine: 'room_dir = ../..' }), 'utf8');
    const cfgParent = loadConfig({ scriptDir: env.scriptDir });
    assert.equal(cfgParent.general.roomDir, path.resolve(env.roomDir));
    assert.equal(cfgParent.stateDir, path.join(path.resolve(env.scriptDir), '.post-state'));

    // 3c: 兼容 ${ini_dir} 占位符
    await writeFile(path.join(env.scriptDir, 'livingroom-post.ini'), buildIni({ roomDirLine: 'room_dir = ${ini_dir}/../..' }), 'utf8');
    const cfgPlaceholder = loadConfig({ scriptDir: env.scriptDir });
    assert.equal(cfgPlaceholder.general.roomDir, path.resolve(env.roomDir));
  } finally {
    await env.cleanup();
  }
});

test('4. 自动排除工具包自身目录（scriptDir）与非白名单文件，绝不无用扫描或自触发', async () => {
  const env = await makeTempEnv();
  try {
    await writeFile(path.join(env.scriptDir, 'livingroom-post.ini'), buildIni({ dshDir: env.dshDir }), 'utf8');
    // 在工具自身目录放一个带 -nana.md 后缀的文件 -> 必须被自动跳过
    await writeFile(path.join(env.scriptDir, 'should-ignore-nana.md'), '> 状态：需要看\nhello', 'utf8');
    // 在客厅放普通非白名单文件 -> 必须被忽略
    await writeFile(path.join(env.roomDir, '2026-12', '2026-12-03', 'notes.txt'), 'hi', 'utf8');
    await writeFile(path.join(env.roomDir, '2026-12', '2026-12-03', 'README.md'), 'hi', 'utf8');
    // 在客厅放真正白名单文件
    await writeFile(path.join(env.roomDir, '2026-12', '2026-12-03', '2026-12-03-hello-nana.md'), '> 状态：需要看\nhi', 'utf8');

    const cfg = loadConfig({ scriptDir: env.scriptDir });
    const files = await walkRoomFiles(cfg);
    assert.equal(files.length, 1);
    assert.equal(files[0].relPath, '2026-12/2026-12-03/2026-12-03-hello-nana.md');
    assert.equal(matchAuthorBySuffix('foo-SISI.MD', cfg.members)?.id, 'sisi');
    assert.equal(matchesIgnorePattern('2026-12/foo.tmp', cfg.general.ignorePatterns), true);
  } finally {
    await env.cleanup();
  }
});

test('5. 顶部规范信封头解析（支持粗体、加急前缀、仅扫前 20 行防末尾客气句误吞）', () => {
  assert.equal(parseEnvelopePriority('# 标题\n> **状态：需要看**\n正文', 'a-sisi.md'), 'normal');
  assert.equal(parseEnvelopePriority('# 标题\n> 状态：仅归档\n正文', 'a-sisi.md'), 'archive');
  assert.equal(parseEnvelopePriority('# 标题\n> **状态：紧急**\n正文', 'a-sisi.md'), 'urgent');
  assert.equal(parseEnvelopePriority('无状态头默认需要看', 'a-nana.md'), 'normal');
  assert.equal(parseEnvelopePriority('> 状态：仅归档\n内容', 'urgent-alert-nana.md', 'urgent-'), 'urgent');

  // 第 25 行才出现“状态：仅归档”绝不能误吞顶部干货
  const longDoc = '# 提案\n' + '干货行\n'.repeat(23) + '> 状态：仅归档\n';
  assert.equal(parseEnvelopePriority(longDoc, 'a-nana.md'), 'normal');
});

test('6. baseline_on_start = true 首次启动仅建基线不刷屏，随后新条才原子写入 DSH pending.json', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(path.join(dayDir, 'old1-nana.md'), '> 状态：需要看\n历史1', 'utf8');
    await writeFile(path.join(dayDir, 'old2-nana.md'), '> 状态：需要看\n历史2', 'utf8');
    await writeFile(path.join(env.scriptDir, 'livingroom-post.ini'), buildIni({ dshDir: env.dshDir }), 'utf8');

    const cfg = loadConfig({ scriptDir: env.scriptDir });
    const logs = [];
    const dayTime = new Date(2026, 11, 3, 14, 0, 0);

    // 首次扫描 -> 建基线，0 推送
    const first = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: dayTime,
      stabilityDelayMs: 0,
      log: (m) => logs.push(m),
    });
    assert.equal(first.action, 'noop');
    const pendingPath = path.join(env.dshDir, 'state', 'pending.json');
    assert.equal(existsSync(pendingPath), false);
    assert.ok(logs.some((l) => l.includes('建账 2 个历史文件，不推送')));

    // 新增 1 份 nana 的条子 -> 触发 DSH 原子投递
    await writeFile(path.join(dayDir, 'new-nana.md'), '> 状态：需要看\n新提案', 'utf8');
    const second = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 14, 5, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(second.action, 'delivered');
    assert.equal(existsSync(pendingPath), true);

    const pendingJson = JSON.parse(await readFile(pendingPath, 'utf8'));
    assert.equal(typeof pendingJson.ts, 'number');
    assert.equal(pendingJson.kind, 'letter');  // 2026-12-13：透传标记，防渲染层套「用户在页面上选好了」的壳
    assert.equal(pendingJson.sessionId, 'sess-sisi-001');
    assert.ok(pendingJson.text.includes('new-nana.md'));
    assert.ok(pendingJson.text.includes('自动传信'));

    // 确认无残留 .tmp 文件
    const stateFiles = await readdir(path.join(env.dshDir, 'state'));
    assert.deepEqual(stateFiles, ['pending.json']);

    // 幂等性：再扫一次不重推
    const third = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 14, 6, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(third.action, 'noop');

    // 文件内容修改后（sha256 变化）-> 再次推送且 ts 更新
    await writeFile(path.join(dayDir, 'new-nana.md'), '> 状态：需要看\n新提案（补充修订）', 'utf8');
    const fourth = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 14, 7, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(fourth.action, 'delivered');
    const pendingJson2 = JSON.parse(await readFile(pendingPath, 'utf8'));
    assert.ok(pendingJson2.ts > pendingJson.ts);
  } finally {
    await env.cleanup();
  }
});

test('7. > 状态：仅归档 只记已读指纹、绝不唤醒，且作者本人写的条绝不推给自己', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(path.join(env.scriptDir, 'livingroom-post.ini'), buildIni({ dshDir: env.dshDir }), 'utf8');
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });

    await writeFile(path.join(dayDir, 'archive-only-nana.md'), '> **状态：仅归档**\n纯备忘', 'utf8');
    await writeFile(path.join(dayDir, 'self-note-sisi.md'), '> 状态：需要看\n汐汐自己写的', 'utf8');

    const res = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 15, 0, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(res.action, 'noop');
    assert.equal(res.archived.length, 1);
    assert.equal(existsSync(path.join(env.dshDir, 'state', 'pending.json')), false);
  } finally {
    await env.cleanup();
  }
});

test('8. 跨午夜静默期拦截并留痕，静默结束后第一行带文件名+时间清单补报；加急件穿透静默', async () => {
  const env = await makeTempEnv();
  try {
    const quiet = parseQuietHours('23:00-08:00');
    assert.equal(isInQuietHours(new Date(2026, 11, 3, 23, 30, 0), quiet), true);
    assert.equal(isInQuietHours(new Date(2026, 11, 4, 7, 59, 0), quiet), true);
    assert.equal(isInQuietHours(new Date(2026, 11, 4, 8, 0, 0), quiet), false);

    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(path.join(env.scriptDir, 'livingroom-post.ini'), buildIni({ dshDir: env.dshDir }), 'utf8');
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });

    // 23:30 落入普通条 -> 静默积压
    await writeFile(path.join(dayDir, 'late-nana.md'), '> 状态：需要看\n晚间普通条', 'utf8');
    const rQuiet = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 23, 30, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(rQuiet.action, 'deferred');
    assert.equal(rQuiet.backlog.length, 1);
    assert.equal(existsSync(path.join(env.dshDir, 'state', 'pending.json')), false);

    const pauseLog = await readFile(path.join(cfg.stateDir, 'watcher-paused.log'), 'utf8');
    assert.ok(pauseLog.includes('late-nana.md'));
    assert.ok(pauseLog.includes('quiet_hours'));

    // 08:05 静默结束 -> 自动补报清单（带文件名与时间）
    const rWake = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 4, 8, 5, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(rWake.action, 'delivered');
    assert.ok(rWake.delivery.text.startsWith('【暂停/静默期间积压 1 条】'));
    assert.ok(rWake.delivery.text.includes('late-nana.md'));
    assert.ok(rWake.delivery.text.includes('23:30:00'));

    // 23:40 落入加急条 -> 穿透静默立即投递
    await writeFile(path.join(dayDir, 'urgent-hotfix-nana.md'), '# 线上告警\n快看', 'utf8');
    const rUrgent = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 4, 23, 40, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(rUrgent.action, 'delivered');
    assert.ok(rUrgent.delivery.text.includes('urgent-hotfix-nana.md'));
    assert.ok(rUrgent.delivery.text.includes('紧急'));
  } finally {
    await env.cleanup();
  }
});

test('9. PAUSE_WATCHER 一键暂停与限流熔断均写入积压与日志，恢复后补报', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, maxPerHour: 2, maxPerDay: 5 }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });

    // 新建暂停文件
    const pauseFile = path.join(env.roomDir, 'PAUSE_WATCHER');
    await writeFile(pauseFile, 'paused by yu', 'utf8');
    await writeFile(path.join(dayDir, 'p1-nana.md'), '> 状态：需要看\n暂停期间条', 'utf8');

    const rPaused = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 10, 0, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(rPaused.action, 'deferred');
    assert.ok(rPaused.reason.includes('PAUSE_WATCHER'));

    // 删除暂停文件 -> 补报成功（消耗第 1 次小时额度）
    await rm(pauseFile);
    const rResume = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 10, 1, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(rResume.action, 'delivered');

    // 第 2 次小时额度
    await writeFile(path.join(dayDir, 'p2-nana.md'), '> 状态：需要看\n2', 'utf8');
    const r2 = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 10, 2, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(r2.action, 'delivered');

    // 第 3 次 -> 触发小时限流熔断（2/2）
    await writeFile(path.join(dayDir, 'p3-nana.md'), '> 状态：需要看\n3', 'utf8');
    const r3 = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 10, 3, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(r3.action, 'deferred');
    assert.ok(r3.reason.includes('rate_limit_hour'));
  } finally {
    await env.cleanup();
  }
});

test('10. SlidingBatchDebouncer 每次变动重置计时，并将同批多文件合并为 1 次触发', async () => {
  const batches = [];
  const debouncer = new SlidingBatchDebouncer(90, (batch) => {
    batches.push({ at: Date.now(), batch });
  });

  const start = Date.now();
  debouncer.add('2026-12/a-sisi.md');
  await new Promise((r) => setTimeout(r, 45));
  debouncer.add('2026-12/b-sisi.md'); // 重置 90ms 计时
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(batches.length, 0, '计时被重置后不应提前触发');

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(batches.length, 1, '安静满宽限期后应一次性合并触发');
  assert.deepEqual(batches[0].batch.sort(), ['2026-12/a-sisi.md', '2026-12/b-sisi.md']);
  assert.ok(batches[0].at - start >= 120);
  debouncer.close();
});

test('11. AGY watch-once：支持实时 fs.watch 合并唤醒退出 + 断线期间新条重启补扫', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, graceSeconds: 0.12 }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.nana, log: () => {} });

    // 11a: 实时 fs.watch 触发 watch-once 并在合并一批后优雅退出
    const controller = new AbortController();
    const watchPromise = runWatchOnce({
      config: cfg,
      targetMemberId: 'nana',
      stabilityDelayMs: 20,
      signal: controller.signal,
      nowFn: () => new Date(2026, 11, 3, 16, 0, 0),
      log: () => {},
    });

    await new Promise((r) => setTimeout(r, 60));
    await writeFile(path.join(dayDir, 'live1-sisi.md'), '> 状态：需要看\n实时1', 'utf8');
    await writeFile(path.join(dayDir, 'live2-sisi.md'), '> 状态：需要看\n实时2', 'utf8');

    const liveRes = await watchPromise;
    assert.equal(liveRes.action, 'delivered');
    assert.equal(liveRes.deliverables.length, 2);
    assert.ok(liveRes.delivery.text.includes('live1-sisi.md'));
    assert.ok(liveRes.delivery.text.includes('live2-sisi.md'));

    // 11b: 断线期间落的新条，下一次挂起 watch-once 立刻补扫吐出不丢信
    await writeFile(path.join(dayDir, 'offline-missed-sisi.md'), '> 状态：需要看\n断线期条', 'utf8');
    const catchupRes = await runWatchOnce({
      config: cfg,
      targetMemberId: 'nana',
      stabilityDelayMs: 0,
      nowFn: () => new Date(2026, 11, 3, 16, 5, 0),
      log: () => {},
    });
    assert.equal(catchupRes.action, 'delivered');
    assert.equal(catchupRes.deliverables.length, 1);
    assert.ok(catchupRes.delivery.text.includes('offline-missed-sisi.md'));
  } finally {
    await env.cleanup();
  }
});

test('12. room_dir 变更安全重建基线、status 体检、以及未知客户端提示自行扩写与自定义适配器注入', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(path.join(dayDir, 'hist-nana.md'), '> 状态：需要看\n历史', 'utf8');

    const extra = `\n[member.coco]\nclient = CLAUDE\nsuffix = -coco.md\n`;
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, extraMembers: extra }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });

    // 先建基线
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.coco, log: () => {} });
    // 新落一条发给 coco 的信
    await writeFile(path.join(dayDir, 'to-coco-nana.md'), '> 状态：需要看\n给新成员', 'utf8');

    // status 只读体检应准确汇报 1 条未读
    const st = await inspectStatus({ config: cfg, targetMemberId: 'coco' });
    assert.equal(st.members[0].unreadOnDisk.length, 1);

    // 内置适配器对未知客户端 CLAUDE 给出清晰自行扩写提示
    await assert.rejects(
      () =>
        processTargetBatch({
          config: cfg,
          targetMember: cfg.members.coco,
          now: new Date(2026, 11, 3, 15, 0, 0),
          stabilityDelayMs: 0,
          log: () => {},
        }),
      /仅实测并支持 AGY 与 DSH/
    );

    // 使用者通过 createAdapterRegistry 注入自定义适配器即可无缝扩写
    const customCalls = [];
    const customAdapters = createAdapterRegistry({
      CLAUDE: async ({ text }) => {
        customCalls.push(text);
        return { delivered: true, client: 'CLAUDE', text };
      },
    });
    const customRes = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.coco,
      now: new Date(2026, 11, 3, 15, 1, 0),
      stabilityDelayMs: 0,
      adapters: customAdapters,
      log: () => {},
    });
    assert.equal(customRes.action, 'delivered');
    assert.equal(customCalls.length, 1);

    // room_dir 变更时自动安全重建基线不误炸
    const newRoom = path.join(env.root, 'OtherRoom');
    await mkdir(newRoom, { recursive: true });
    await writeFile(path.join(newRoom, 'old-in-other-nana.md'), '> 状态：需要看\n旧', 'utf8');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ roomDirLine: `room_dir = ${newRoom}`, dshDir: env.dshDir }),
      'utf8'
    );
    const cfgChanged = loadConfig({ scriptDir: env.scriptDir });
    const logs = [];
    const rChanged = await processTargetBatch({
      config: cfgChanged,
      targetMember: cfgChanged.members.sisi,
      now: new Date(2026, 11, 3, 15, 5, 0),
      stabilityDelayMs: 0,
      log: (m) => logs.push(m),
    });
    assert.equal(rChanged.action, 'noop');
  } finally {
    await env.cleanup();
  }
});

test('13. 投递失败绝不提前标记 seen 或清空 backlog（修复配置后零丢信）+ count 补报模式', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    // 故意留空 dsh_companion_dir 触发投递报错
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: '', backlogReport: 'count' }),
      'utf8'
    );
    const cfgBad = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfgBad, targetMember: cfgBad.members.sisi, log: () => {} });

    // 先在静默期积压 1 条
    await writeFile(path.join(dayDir, 'q-nana.md'), '> 状态：需要看\n静默条', 'utf8');
    const deferred = await processTargetBatch({
      config: cfgBad,
      targetMember: cfgBad.members.sisi,
      now: new Date(2026, 11, 3, 23, 30, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(deferred.action, 'deferred');

    // 白天新增 1 条但 dsh_companion_dir 为空 -> 抛错，且不丢新条也不清积压
    await writeFile(path.join(dayDir, 'day-nana.md'), '> 状态：需要看\n白天条', 'utf8');
    await assert.rejects(
      () =>
        processTargetBatch({
          config: cfgBad,
          targetMember: cfgBad.members.sisi,
          now: new Date(2026, 11, 4, 9, 0, 0),
          stabilityDelayMs: 0,
          log: () => {},
        }),
      /未配置 dsh_companion_dir/
    );

    // 填好 dsh_companion_dir 后重试 -> 新条与积压（count 模式）全部完整投递
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, backlogReport: 'count' }),
      'utf8'
    );
    const cfgGood = loadConfig({ scriptDir: env.scriptDir });
    const recovered = await processTargetBatch({
      config: cfgGood,
      targetMember: cfgGood.members.sisi,
      now: new Date(2026, 11, 4, 9, 1, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(recovered.action, 'delivered');
    assert.equal(recovered.deliverables.length, 1);
    assert.equal(recovered.backlog.length, 1);
    assert.ok(recovered.delivery.text.includes('【暂停/静默期间积压 1 条，详情见 .post-state/watcher-paused.log】'));
    assert.ok(recovered.delivery.text.includes('day-nana.md'));
  } finally {
    await env.cleanup();
  }
});

test('14. CLI 实弹：--help、缺失默认 ini 返回非 0、跨 cwd 启动仍锁定 ini 基准目录', async () => {
  const { execFileSync } = await import('node:child_process');
  const cliPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'livingroom-post.mjs');
  const env = await makeTempEnv();
  try {
    // 14a: --help 正常返回 0
    const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8', cwd: os.tmpdir() });
    assert.ok(helpOut.includes('livingroom-post'));
    assert.ok(helpOut.includes('watch-once'));

    // 14b: 指向不存在的 ini 必须报错并退出非 0
    let failed = false;
    try {
      execFileSync(process.execPath, [cliPath, 'status', '--config', path.join(env.scriptDir, 'livingroom-post.ini')], {
        encoding: 'utf8',
        cwd: os.tmpdir(),
        stdio: 'pipe',
      });
    } catch (err) {
      failed = err.status !== 0 && String(err.stderr).includes('livingroom-post.ini');
    }
    assert.equal(failed, true);

    // 14c: 从系统 tmpdir 启动 status --json，room_dir = ../.. 依然锁定在 LivingRoom 而非 tmpdir
    const iniFile = path.join(env.scriptDir, 'livingroom-post.ini');
    await writeFile(iniFile, buildIni({ dshDir: env.dshDir }), 'utf8');
    const jsonOut = execFileSync(process.execPath, [cliPath, 'status', '--config', iniFile, '--json'], {
      encoding: 'utf8',
      cwd: os.tmpdir(),
    });
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.roomDir, path.resolve(env.roomDir));
  } finally {
    await env.cleanup();
  }
});

test('15. 全量兜底扫描快路径：大量已 seen 冷文件跳过串行 sleep，新改动文件依然即时抓出', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    for (let i = 0; i < 25; i++) {
      await writeFile(path.join(dayDir, `old-${String(i).padStart(2, '0')}-nana.md`), `> 状态：需要看\n旧信 ${i}`, 'utf8');
    }
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });

    // 25 个冷文件如果串行 sleep(80ms) 至少需要 2000ms；快路径应在 <500ms 内完成
    const t0 = Date.now();
    const resNoop = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      candidateRelPaths: null,
      now: new Date(2026, 11, 3, 16, 0, 0),
      stabilityDelayMs: 80,
      log: () => {},
    });
    const elapsed = Date.now() - t0;
    assert.equal(resNoop.action, 'noop');
    assert.ok(elapsed < 600, `快路径全量扫描耗时过高: ${elapsed}ms`);

    // 写入 1 封新信后，全量扫描应迅速精准投递
    await writeFile(path.join(dayDir, 'fresh-nana.md'), '> 状态：需要看\n最新信', 'utf8');
    const resNew = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      candidateRelPaths: null,
      now: new Date(2026, 11, 3, 16, 1, 0),
      stabilityDelayMs: 50,
      log: () => {},
    });
    assert.equal(resNew.action, 'delivered');
    assert.equal(resNew.deliverables.length, 1);
    assert.ok(resNew.deliverables[0].relPath.endsWith('fresh-nana.md'));
  } finally {
    await env.cleanup();
  }
});

test('16. SlidingBatchDebouncer 的 maxWaitMs 防止持续事件引发滑动防抖饥饿', async () => {
  const batches = [];
  const debouncer = new SlidingBatchDebouncer(80, (batch) => {
    batches.push({ at: Date.now(), batch });
  }, { maxWaitMs: 160 });

  const start = Date.now();
  // 每 40ms 不断追加事件（小于 80ms grace），如果没有 maxWaitMs 将永远无法触发
  for (let i = 0; i < 6; i++) {
    debouncer.add(`2026-12/tick-${i}-nana.md`);
    await new Promise((r) => setTimeout(r, 40));
  }
  await new Promise((r) => setTimeout(r, 120));
  debouncer.close();

  assert.ok(batches.length >= 1, 'maxWaitMs 到期应强制触发至少一次 flush');
  assert.ok(batches[0].at - start < 240, `首次强制触发不应被无限拖延，实际 ${batches[0].at - start}ms`);
});

test('17. runWatchForever 常驻模式：作者自写不干扰、忙时不丢批次、兜底轮询排除防抖中文件', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, graceSeconds: 0.1, fallbackPollSeconds: 0.25 }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });

    const delivered = [];
    // 用略慢的自定义 DSH 适配器制造真实 busy 窗口，验证忙时新到批次不被静默丢弃
    const adapters = createAdapterRegistry({
      DSH: async ({ text, items }) => {
        await new Promise((r) => setTimeout(r, 120));
        delivered.push({ items: items.map((i) => i.relPath), text });
        return { delivered: true, client: 'DSH', text };
      },
    });

    const controller = new AbortController();
    const watchPromise = runWatchForever({
      config: cfg,
      targetMemberId: 'sisi',
      stabilityDelayMs: 10,
      adapters,
      signal: controller.signal,
      nowFn: () => new Date(2026, 11, 3, 17, 0, 0),
      log: () => {},
    });

    await new Promise((r) => setTimeout(r, 60));
    // sisi 自己写信不应干扰
    await writeFile(path.join(dayDir, 'self-note-sisi.md'), '> 状态：需要看\n自己写', 'utf8');
    // 第一封 nana 来信触发投递（进入 120ms busy 窗口）
    await writeFile(path.join(dayDir, 'first-nana.md'), '> 状态：需要看\n第一封', 'utf8');
    await new Promise((r) => setTimeout(r, 140));
    // 在 busy 期间立刻落第二封 nana 来信
    await writeFile(path.join(dayDir, 'second-nana.md'), '> 状态：需要看\n第二封', 'utf8');

    // 等待两封都投递完成
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const allRel = delivered.flatMap((d) => d.items);
      if (allRel.some((p) => p.endsWith('first-nana.md')) && allRel.some((p) => p.endsWith('second-nana.md'))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    controller.abort();
    await watchPromise;

    const allDelivered = delivered.flatMap((d) => d.items);
    assert.ok(allDelivered.some((p) => p.endsWith('first-nana.md')), '应投递 first-nana.md');
    assert.ok(allDelivered.some((p) => p.endsWith('second-nana.md')), 'busy 期间落下的 second-nana.md 绝不能被吞');
    assert.ok(!allDelivered.some((p) => p.endsWith('self-note-sisi.md')), '不应向作者本人推送');
  } finally {
    await env.cleanup();
  }
});

test('18. 命令行成员校验：严格核对 livingroom-post 与 --for <member> 边界，绝不跨成员误认', () => {
  assert.equal(
    matchesMemberPostmanCommandLine(
      '"D:\\node\\node.exe" "D:\\Sharing\\living-room\\packages\\livingroom-post\\livingroom-post.mjs" watch-once --for nana',
      'nana',
      { mode: 'watch-once' }
    ),
    true
  );
  assert.equal(
    matchesMemberPostmanCommandLine('node livingroom-post.mjs watch-once --for=nana', 'nana', { mode: 'watch-once' }),
    true
  );
  assert.equal(
    matchesMemberPostmanCommandLine('node livingroom-post.mjs watch-once --for "nana"', 'nana', { mode: 'watch-once' }),
    true
  );
  // 跨成员绝不匹配
  assert.equal(
    matchesMemberPostmanCommandLine('node livingroom-post.mjs watch-once --for sisi', 'nana', { mode: 'watch-once' }),
    false
  );
  // 前缀子串绝不误匹配
  assert.equal(
    matchesMemberPostmanCommandLine('node livingroom-post.mjs watch-once --for nana2', 'nana', { mode: 'watch-once' }),
    false
  );
  // 多个 --for 以最后一个为准
  assert.equal(
    matchesMemberPostmanCommandLine('node livingroom-post.mjs watch-once --for sisi --for nana', 'nana', { mode: 'watch-once' }),
    true
  );
  // PID 被无关程序复用绝不匹配
  assert.equal(
    matchesMemberPostmanCommandLine('C:\\Windows\\notepad.exe --for nana', 'nana', { mode: 'watch-once' }),
    false
  );
  // 多目标无 --for 仅允许 mode === watch 且命令非 watch-once
  assert.equal(
    matchesMemberPostmanCommandLine('node livingroom-post.mjs watch', 'nana', { mode: 'watch' }),
    true
  );
  assert.equal(
    matchesMemberPostmanCommandLine('node livingroom-post.mjs watch-once', 'nana', { mode: 'watch' }),
    false
  );
});

test('19. 成员级分锁并行共存（nana/sisi 互不阻塞）、同成员互斥、多锁失败回滚与归属 token 防误删', async () => {
  const env = await makeTempEnv();
  try {
    const stateDir = path.join(env.scriptDir, '.post-state');

    // nana 与 sisi 独立分锁：lock-nana.pid / lock-sisi.pid 并行零冲突
    const lockNana = acquireMemberLock(stateDir, 'nana', { mode: 'watch-once' });
    const lockSisi = acquireMemberLock(stateDir, 'sisi', { mode: 'watch-once' });
    assert.equal(path.basename(lockNana.lockPath), 'lock-nana.pid');
    assert.equal(path.basename(lockSisi.lockPath), 'lock-sisi.pid');
    assert.equal(existsSync(lockNana.lockPath), true);
    assert.equal(existsSync(lockSisi.lockPath), true);

    // 同成员重入立刻拒绝
    assert.throws(
      () => acquireMemberLock(stateDir, 'nana', { mode: 'watch-once' }),
      (err) => err instanceof MemberLockConflictError && err.code === 'ELOCKED' && err.memberId === 'nana'
    );

    // 释放 nana 后，多成员取锁 ['nana', 'sisi'] 因 sisi 冲突必须回滚释放刚拿到的 lock-nana.pid
    assert.equal(lockNana.release(), true);
    assert.equal(existsSync(lockNana.lockPath), false);
    assert.throws(
      () => acquireMemberLocks(stateDir, ['nana', 'sisi'], { mode: 'watch' }),
      (err) => err.code === 'ELOCKED' && err.memberId === 'sisi'
    );
    assert.equal(existsSync(lockNana.lockPath), false, '多锁中途失败必须回滚已拿到的 lock-nana.pid');
    assert.equal(existsSync(lockSisi.lockPath), true, '原有 lock-sisi.pid 绝不能受影响');

    // 归属 token 防误删：若锁文件被第三方覆盖成新 token，旧句柄 release() 绝不删除新锁
    const lockNanaOld = acquireMemberLock(stateDir, 'nana', { mode: 'watch-once' });
    await writeFile(
      lockNanaOld.lockPath,
      JSON.stringify({ pid: process.pid, memberId: 'nana', mode: 'watch-once', token: 'newer-owner-token', startedAt: new Date().toISOString() }),
      'utf8'
    );
    assert.equal(lockNanaOld.release(), false, 'token 不匹配时不得误删新持有者锁文件');
    assert.equal(existsSync(lockNanaOld.lockPath), true);

    lockSisi.release();
    assert.equal(existsSync(lockSisi.lockPath), false);
  } finally {
    await env.cleanup();
  }
});

test('20. 陈旧锁与 PID 复用自动回收，活锁/未知命令行保守拒抢', async () => {
  const env = await makeTempEnv();
  try {
    const stateDir = path.join(env.scriptDir, '.post-state');
    await mkdir(stateDir, { recursive: true });
    const lockPath = getMemberLockPath(stateDir, 'nana');

    // 20a: 死 PID 陈旧锁自动回收
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 999991, memberId: 'nana', mode: 'watch-once', token: 'dead-tok', startedAt: '2026-12-14T00:00:00Z' }),
      'utf8'
    );
    const logs = [];
    const recovered1 = acquireMemberLock(stateDir, 'nana', {
      isPidAliveFn: () => false,
      log: (m) => logs.push(m),
    });
    assert.ok(logs.some((l) => l.includes('dead_pid')));
    recovered1.release();

    // 20b: PID 活着但被无关程序复用（或错成员 --for sisi 占了 lock-nana.pid）-> 自动判定陈旧并回收
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 999992, memberId: 'nana', mode: 'watch-once', token: 'reused-tok', startedAt: '2026-12-14T00:00:00Z' }),
      'utf8'
    );
    const recovered2 = acquireMemberLock(stateDir, 'nana', {
      isPidAliveFn: () => true,
      getProcessCommandLineFn: () => 'node livingroom-post.mjs watch-once --for sisi',
    });
    assert.equal(recovered2.pid, process.pid);
    recovered2.release();

    // 20c: PID 活着但无法查询命令行（返回 null）-> 保守判活、绝不强抢
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 999993, memberId: 'nana', mode: 'watch-once', token: 'unknown-tok', startedAt: '2026-12-14T00:00:00Z' }),
      'utf8'
    );
    assert.throws(
      () =>
        acquireMemberLock(stateDir, 'nana', {
          isPidAliveFn: () => true,
          getProcessCommandLineFn: () => null,
        }),
      (err) => err.code === 'ELOCKED' && err.reason === 'alive_unverifiable'
    );

    // 20d: 刚写入半截损坏锁在 staleCorruptMs 内保守拒抢，超龄后自动回收
    await writeFile(lockPath, '{bad json', 'utf8');
    const freshInspect = inspectMemberLock(stateDir, 'nana', { staleCorruptMs: 60_000, nowMs: Date.now() });
    assert.equal(freshInspect.locked, true);
    assert.equal(freshInspect.reason, 'corrupt_fresh');

    const recovered3 = acquireMemberLock(stateDir, 'nana', { staleCorruptMs: 0 });
    assert.equal(recovered3.pid, process.pid);
    recovered3.release();
  } finally {
    await env.cleanup();
  }
});

test('21. 真实双子进程 CLI 实弹：nana/sisi 双开共存、同成员二启以码 2 拒重、status 识别活锁、退出清净', async () => {
  const { spawn, execFileSync } = await import('node:child_process');
  const cliPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
    '..',
    'livingroom-post.mjs'
  );
  const env = await makeTempEnv();

  const waitForOutput = (child, needle, timeoutMs = 6000) =>
    new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`等待输出 "${needle}" 超时，已收：${buf}`)), timeoutMs);
      const onData = (chunk) => {
        buf += String(chunk);
        if (buf.includes(needle)) {
          clearTimeout(timer);
          child.stdout.off('data', onData);
          child.stderr.off('data', onData);
          resolve(buf);
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`子进程提前退出（code=${code}），输出：${buf}`));
      });
    });

  let procNana = null;
  let procSisi = null;
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    const iniFile = path.join(env.scriptDir, 'livingroom-post.ini');
    await writeFile(
      iniFile,
      buildIni({ dshDir: env.dshDir, graceSeconds: 0.1, quietHours: 'off' }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.nana, log: () => {} });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });

    // 启动子进程 1：--for nana
    procNana = spawn(process.execPath, [cliPath, 'watch-once', '--for', 'nana', '--config', iniFile], {
      cwd: os.tmpdir(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForOutput(procNana, 'watch-once ready');
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'nana')), true);

    // 同一成员二次启动 -> 必须被成员锁拒绝（退出码 2），绝不影响子进程 1
    let dupCode = null;
    let dupStderr = '';
    try {
      execFileSync(process.execPath, [cliPath, 'watch-once', '--for', 'nana', '--config', iniFile], {
        encoding: 'utf8',
        cwd: os.tmpdir(),
        stdio: 'pipe',
      });
    } catch (err) {
      dupCode = err.status;
      dupStderr = String(err.stderr || '');
    }
    assert.equal(dupCode, 2, `同成员重复启动应以退出码 2 拒绝，实际=${dupCode}，stderr=${dupStderr}`);
    assert.ok(dupStderr.includes('LOCKED') && dupStderr.includes('nana'));

    // 另一成员启动：--for sisi -> 必须与 nana 并行共存！
    procSisi = spawn(process.execPath, [cliPath, 'watch-once', '--for', 'sisi', '--config', iniFile], {
      cwd: os.tmpdir(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForOutput(procSisi, 'watch-once ready');
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'sisi')), true);

    // status --json 应准确核验两把活锁（真实查验命令行）
    const statusJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'status', '--config', iniFile, '--json'], {
        encoding: 'utf8',
        cwd: os.tmpdir(),
      })
    );
    const stNana = statusJson.members.find((m) => m.id === 'nana');
    const stSisi = statusJson.members.find((m) => m.id === 'sisi');
    assert.equal(stNana.lock.locked, true);
    assert.equal(stNana.lock.pid, procNana.pid);
    assert.equal(stSisi.lock.locked, true);
    assert.equal(stSisi.lock.pid, procSisi.pid);

    // 给 nana 投递一封信让 procNana 正常完成退出 -> lock-nana.pid 释放，lock-sisi.pid 稳稳在岗
    const nanaExit = new Promise((resolve) => procNana.once('exit', (code) => resolve(code)));
    await writeFile(path.join(dayDir, 'wakeup-sisi.md'), '> 状态：需要看\n唤醒 nana 退出释锁', 'utf8');
    const exitCode = await nanaExit;
    procNana = null;
    assert.equal(exitCode, 0);
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'nana')), false, 'nana 正常退出后必须释放 lock-nana.pid');
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'sisi')), true, 'nana 退出绝不能影响 sisi 锁');

    // 给 sisi 投递一封信让 procSisi 同样正常退出释锁
    const sisiExit = new Promise((resolve) => procSisi.once('exit', (code) => resolve(code)));
    await writeFile(path.join(dayDir, 'wakeup-nana.md'), '> 状态：需要看\n唤醒 sisi 退出释锁', 'utf8');
    const sisiCode = await sisiExit;
    procSisi = null;
    assert.equal(sisiCode, 0);
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'sisi')), false, 'sisi 正常退出后必须释放 lock-sisi.pid');
  } finally {
    if (procNana && procNana.exitCode === null) procNana.kill();
    if (procSisi && procSisi.exitCode === null) procSisi.kill();
    await new Promise((r) => setTimeout(r, 80));
    await env.cleanup();
  }
});

test('22. 单调时钟限流守护：系统墙钟回拨 2 小时时，仍死死兜住限流熔断不放行', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, maxPerHour: 2, maxPerDay: 5 }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });

    let fakeMono = 100_000;
    const guard = new MonotonicRateGuard({
      maxPerHour: cfg.general.maxPerHour,
      maxPerDay: cfg.general.maxPerDay,
      monoNow: () => fakeMono,
    });

    // 正常发 2 封（墙钟 14:00, 14:01；单调时钟 100s, 110s）
    await writeFile(path.join(dayDir, 'm1-nana.md'), '> 状态：需要看\n1', 'utf8');
    const r1 = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 14, 0, 0),
      stabilityDelayMs: 0,
      monotonicRateGuard: guard,
      log: () => {},
    });
    assert.equal(r1.action, 'delivered');

    fakeMono += 10_000;
    await writeFile(path.join(dayDir, 'm2-nana.md'), '> 状态：需要看\n2', 'utf8');
    const r2 = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 14, 1, 0),
      stabilityDelayMs: 0,
      monotonicRateGuard: guard,
      log: () => {},
    });
    assert.equal(r2.action, 'delivered');

    // 墙钟被 NTP / 系统异常暴力回拨 2 小时到 12:00（墙钟 checkRateLimit 会把未来时间戳丢弃误判 0/2），
    // 但单调时钟仅过 +10s -> MonotonicRateGuard 必须死死拦住！
    fakeMono += 10_000;
    await writeFile(path.join(dayDir, 'm3-nana.md'), '> 状态：需要看\n3', 'utf8');
    const r3 = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 12, 0, 0),
      stabilityDelayMs: 0,
      monotonicRateGuard: guard,
      log: () => {},
    });
    assert.equal(r3.action, 'deferred');
    assert.ok(r3.reason.includes('monotonic_rate_limit_hour'), `期望单调限流拦截，实际：${r3.reason}`);

    // 单调时钟真实滑过 61 分钟后解封并补报积压
    fakeMono += 61 * 60 * 1000;
    const r4 = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 3, 13, 1, 0),
      stabilityDelayMs: 0,
      monotonicRateGuard: guard,
      log: () => {},
    });
    assert.equal(r4.action, 'delivered');
    assert.equal(r4.backlog.length, 1);
  } finally {
    await env.cleanup();
  }
});

test('23. SlidingBatchDebouncer 基于单调时钟执行 maxWaitMs 硬截断且可观测统计', () => {
  let fakeMono = 5_000;
  const flushed = [];
  const debouncer = new SlidingBatchDebouncer(
    500,
    (batch) => {
      flushed.push(batch);
    },
    { maxWaitMs: 1_000, monoNow: () => fakeMono }
  );

  debouncer.add('2026-12/a-sisi.md');
  fakeMono += 400;
  assert.equal(debouncer.getStats().elapsedSinceFirstMs, 400);
  debouncer.add('2026-12/b-sisi.md');
  assert.equal(flushed.length, 0);

  // 单调时钟越过 maxWaitMs=1000 -> 下一次 add 立即强制 flush，不再被新事件无限拖延
  fakeMono += 700; // elapsed = 1100 >= 1000
  debouncer.add('2026-12/c-sisi.md');
  assert.equal(flushed.length, 1);
  assert.deepEqual(flushed[0].sort(), ['2026-12/a-sisi.md', '2026-12/b-sisi.md', '2026-12/c-sisi.md']);
  assert.equal(debouncer.getStats().pendingCount, 0);
  assert.equal(debouncer.getStats().elapsedSinceFirstMs, 0);
  debouncer.close();
});

test('24. runWatchOnce 与 runWatchForever 在 Abort 中止后 100% 自动释放各自成员锁', async () => {
  const env = await makeTempEnv();
  try {
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, graceSeconds: 0.1 }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });

    const c1 = new AbortController();
    const p1 = runWatchOnce({
      config: cfg,
      targetMemberId: 'nana',
      stabilityDelayMs: 0,
      signal: c1.signal,
      log: () => {},
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'nana')), true);
    c1.abort();
    const r1 = await p1;
    assert.equal(r1.action, 'aborted');
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'nana')), false);

    // 多目标 runWatchForever 同时锁 nana + sisi，Abort 后两把锁全部释放
    const c2 = new AbortController();
    const p2 = runWatchForever({
      config: cfg,
      targetMemberId: null,
      stabilityDelayMs: 0,
      signal: c2.signal,
      log: () => {},
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'nana')), true);
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'sisi')), true);
    c2.abort();
    const r2 = await p2;
    assert.equal(r2.action, 'stopped');
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'nana')), false);
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'sisi')), false);
  } finally {
    await env.cleanup();
  }
});

test('25. 预中止 AbortSignal 传入 runWatchOnce 与 runWatchForever 不拿锁、不补扫、零投递优雅退出且零 ReferenceError', async () => {
  const env = await makeTempEnv();
  try {
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, graceSeconds: 0.1 }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    // 先建完基线，再放入一封真实未读新信 x-nana.md（收件人 sisi）
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.nana, log: () => {} });
    await writeFile(path.join(env.roomDir, '2026-12-19-x-nana.md'), '> 状态：需要看\n预中止时绝不应被投递', 'utf8');

    const pendingPath = path.join(env.dshDir, 'state', 'pending.json');

    const preAborted1 = new AbortController();
    preAborted1.abort();
    const r1 = await runWatchOnce({
      config: cfg,
      targetMemberId: 'sisi',
      stabilityDelayMs: 0,
      signal: preAborted1.signal,
      log: () => {},
    });
    assert.equal(r1.action, 'aborted');
    assert.equal(existsSync(pendingPath), false, '预中止的 runWatchOnce 绝不能触发初始补扫投递');
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'sisi')), false);

    const preAborted2 = new AbortController();
    preAborted2.abort();
    const r2 = await runWatchForever({
      config: cfg,
      targetMemberId: null,
      stabilityDelayMs: 0,
      signal: preAborted2.signal,
      log: () => {},
    });
    assert.equal(r2.action, 'stopped');
    assert.equal(existsSync(pendingPath), false, '预中止的 runWatchForever 绝不能触发初始补扫投递');
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'nana')), false);
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'sisi')), false);
  } finally {
    await env.cleanup();
  }
});

test('26. memberId 防撞锁双保险：config 拒止特殊/中文 ID，底层 lock 哈希隔离 a:b vs a/b 与中文 ID', async () => {
  const env = await makeTempEnv();
  try {
    // 1) 配置层拒绝非法字符 memberId
    for (const badId of ['a:b', 'a/b', '中文名']) {
      const badIni = path.join(env.root, `bad-${Math.random().toString(36).slice(2)}.ini`);
      await writeFile(
        badIni,
        [
          '[general]',
          `room_dir = ${env.roomDir}`,
          '',
          `[member.${badId}]`,
          'client = AGY',
          'suffix = -bad.md',
        ].join('\n'),
        'utf8'
      );
      assert.throws(() => loadConfig({ scriptDir: env.scriptDir, configPath: badIni }), /非法字符/);
    }

    // 2) 底层 getMemberLockPath / acquireMemberLock / inspectMemberLock 永不因符号折叠或合法ID撞锁
    const stateDir = path.join(env.scriptDir, '.post-state');
    const pColon = getMemberLockPath(stateDir, 'a:b');
    const pSlash = getMemberLockPath(stateDir, 'a/b');
    assert.notEqual(pColon, pSlash, 'a:b 与 a/b 绝不能映射到同一锁路径');
    assert.ok(path.basename(pColon).includes('~'), '非法 ID 必须落入 ~ 独立命名空间');
    // 即使故意构造与哈希串同名的合法 ASCII ID（含 - 与 _），也绝不能与非法 ID 哈希分支碰撞
    assert.notEqual(pColon, getMemberLockPath(stateDir, 'a_b-6783a31e'), '非法 ID 绝不能与合法 ID a_b-6783a31e 撞锁');
    const hashSuffix = path.basename(pColon).replace(/^lock-a_b~/, '').replace(/\.pid$/, '');
    assert.notEqual(
      pColon,
      getMemberLockPath(stateDir, `a_b-${hashSuffix}`),
      '非法 ID 哈希分支绝不能与同名合法 ASCII ID 撞锁'
    );
    assert.notEqual(
      getMemberLockPath(stateDir, '奈奈'),
      getMemberLockPath(stateDir, '汐汐'),
      '不同中文 ID 绝不能映射到同一锁路径'
    );
    // 合法 ASCII ID 仍保持洁净无 ~ 文件名
    assert.equal(path.basename(getMemberLockPath(stateDir, 'nana')), 'lock-nana.pid');

    const fakeAliveCmd = () => 'node livingroom-post.mjs watch-once --for "a:b"';
    const lockColon = acquireMemberLock(stateDir, 'a:b', {
      mode: 'watch-once',
      isPidAliveFn: () => true,
      getProcessCommandLineFn: fakeAliveCmd,
    });
    try {
      const inspectSlash = inspectMemberLock(stateDir, 'a/b', {
        isPidAliveFn: () => true,
        getProcessCommandLineFn: fakeAliveCmd,
      });
      assert.equal(inspectSlash.locked, false);
      assert.equal(inspectSlash.stale, false, 'a/b 绝不能把活着的 a:b 锁误判为 stale');
      assert.notEqual(
        getMemberStatePath(stateDir, 'a:b'),
        getMemberStatePath(stateDir, 'a/b'),
        'a:b 与 a/b 的状态账本路径也必须同步隔离'
      );
    } finally {
      lockColon.release();
    }
  } finally {
    await env.cleanup();
  }
});

test('27. DSH 适配器写入 state/pending.json 必含 kind="letter" 语义透传且原子无 .tmp 残留', async () => {
  const env = await makeTempEnv();
  try {
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    const res = await deliverToDsh({
      targetMember: cfg.members.sisi,
      text: '测试信件正文',
      now: new Date('2026-12-19T12:00:00+08:00'),
    });
    assert.equal(res.delivered, true);
    const pendingPath = path.join(env.dshDir, 'state', 'pending.json');
    const payload = JSON.parse(await readFile(pendingPath, 'utf8'));
    assert.equal(payload.kind, 'letter');
    assert.equal(payload.text, '测试信件正文');
    assert.equal(payload.sessionId, 'sess-sisi-001');
    const stateEntries = await readdir(path.join(env.dshDir, 'state'));
    assert.equal(stateEntries.some((f) => f.includes('.tmp')), false, '原子写入后绝不应残留 .tmp');
  } finally {
    await env.cleanup();
  }
});



test('28. [#20] README 默认根目录部署（room_dir 留空）可正常扫描投递客厅信件，同时自动排除工具自身源码与状态目录', async () => {
  const env = await makeTempEnv();
  try {
    const rootRoom = env.scriptDir;
    await mkdir(path.join(rootRoom, 'lib'), { recursive: true });
    await mkdir(path.join(rootRoom, 'test'), { recursive: true });
    await mkdir(path.join(rootRoom, '2026-12'), { recursive: true });

    // 工具自身文件（含一个放在 lib/ 里的假后缀文件）必须全部排除
    await writeFile(path.join(rootRoom, 'livingroom-post.mjs'), '// script', 'utf8');
    await writeFile(path.join(rootRoom, 'README.md'), '# doc', 'utf8');
    await writeFile(path.join(rootRoom, 'lib', 'internal-nana.md'), '> 状态：需要看\n工具内部文件', 'utf8');

    // 真实客厅信件（根目录与普通子目录）必须全部命中
    await writeFile(path.join(rootRoom, 'hello-nana.md'), '> 状态：需要看\n根目录信件', 'utf8');
    await writeFile(path.join(rootRoom, '2026-12', 'sub-nana.md'), '> 状态：需要看\n子目录信件', 'utf8');

    await writeFile(
      path.join(rootRoom, 'livingroom-post.ini'),
      buildIni({ roomDirLine: 'room_dir =', dshDir: env.dshDir, baselineOnStart: false, quietHours: 'off' }),
      'utf8'
    );

    const cfg = loadConfig({ scriptDir: rootRoom });
    assert.equal(cfg.general.roomDir, path.resolve(rootRoom));
    const files = await walkRoomFiles(cfg);
    assert.deepEqual(
      files.map((f) => f.relPath),
      ['2026-12/sub-nana.md', 'hello-nana.md']
    );

    const res = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 20, 14, 0, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(res.action, 'delivered');
    assert.equal(res.deliverables.length, 2);
  } finally {
    await env.cleanup();
  }
});

test('29. [#02/#08/#09/#10] 大小写等价冲突拒止、锁与账本同源隔离、__proto__ 成员完整保留、超长/保留名拒止', async () => {
  const env = await makeTempEnv();
  try {
    // 29a: [#02] Windows 大小写等价配置必须被拒绝
    const caseIni = path.join(env.root, 'case-clash.ini');
    await writeFile(
      caseIni,
      `[general]
room_dir = ${env.roomDir}

[member.Alice]
client = AGY
suffix = -one.md

[member.alice]
client = AGY
suffix = -two.md
`,
      'utf8'
    );
    assert.throws(() => loadConfig({ scriptDir: env.scriptDir, configPath: caseIni }), /大小写/);

    // 29b: [#02/#08/#10] 底层锁与状态路径对大小写、特殊字符、230 字符超长 ID 完全同源隔离且永不超 255 字符
    const stateDir = path.join(env.scriptDir, '.post-state');
    assert.notEqual(
      getMemberLockPath(stateDir, 'Alice').toLowerCase(),
      getMemberLockPath(stateDir, 'alice').toLowerCase()
    );
    assert.notEqual(
      getMemberStatePath(stateDir, 'Alice').toLowerCase(),
      getMemberStatePath(stateDir, 'alice').toLowerCase()
    );
    assert.notEqual(getMemberStatePath(stateDir, 'a:b'), getMemberStatePath(stateDir, 'a/b'));
    const longId = 'a'.repeat(230);
    assert.ok(path.basename(getMemberLockPath(stateDir, longId)).length < 100);
    assert.ok(path.basename(getMemberStatePath(stateDir, longId)).length < 100);

    // 29c: [#10] 配置层拒绝超长 ID 与保留名
    const longIni = path.join(env.root, 'long-id.ini');
    await writeFile(
      longIni,
      `[general]\nroom_dir = ${env.roomDir}\n[member.${longId}]\nclient = AGY\nsuffix = -long.md\n`,
      'utf8'
    );
    assert.throws(() => loadConfig({ scriptDir: env.scriptDir, configPath: longIni }), /长度超限/);

    const reservedIni = path.join(env.root, 'reserved-id.ini');
    await writeFile(
      reservedIni,
      `[general]\nroom_dir = ${env.roomDir}\n[member.CON]\nclient = AGY\nsuffix = -con.md\n`,
      'utf8'
    );
    assert.throws(() => loadConfig({ scriptDir: env.scriptDir, configPath: reservedIni }), /保留文件名/);

    // 29d: [#09] [member.__proto__] 绝不被原型 setter 吞掉
    const protoIni = path.join(env.root, 'proto-member.ini');
    await writeFile(
      protoIni,
      `[general]
room_dir = ${env.roomDir}

[member.__proto__]
client = AGY
suffix = -proto.md

[member.bob]
client = AGY
suffix = -bob.md
`,
      'utf8'
    );
    const protoCfg = loadConfig({ scriptDir: env.scriptDir, configPath: protoIni });
    assert.deepEqual(Object.keys(protoCfg.members).sort(), ['__proto__', 'bob']);
    assert.equal(selectTargetMembers(protoCfg, '__proto__')[0].id, '__proto__');
    assert.equal(selectTargetMembers(protoCfg, null).length, 2);
  } finally {
    await env.cleanup();
  }
});

test('30. [#01/#06/#07] 陈旧锁回收临界区防 TOCTOU、建锁 ENOSPC 零残留损坏锁、release 瞬时 EPERM 重试与失败不提前放弃', async () => {
  const fsSync = await import('node:fs');
  const env = await makeTempEnv();
  try {
    const stateDir = path.join(env.scriptDir, '.post-state');
    await mkdir(stateDir, { recursive: true });
    const lockPath = getMemberLockPath(stateDir, 'nana');

    // 30a: [#01] 注入竞争窗口——A 判定 stale 后、进入 opLock 重读前，外部已替换为新持有者 B 的活锁 -> A 绝不能删除 B 的锁
    const stalePayload = JSON.stringify({
      pid: 999990,
      memberId: 'nana',
      mode: 'watch-once',
      token: 'stale-x',
      startedAt: '2026-12-14T00:00:00Z',
    });
    const newOwnerPayload = JSON.stringify({
      pid: 888888,
      memberId: 'nana',
      mode: 'watch-once',
      token: 'winner-y',
      startedAt: '2026-12-20T10:00:00Z',
    });
    await writeFile(lockPath, stalePayload, 'utf8');

    let readCount = 0;
    let swapped = false;
    const raceFsOps = {
      readFileSync(p, enc) {
        const res = fsSync.readFileSync(p, enc);
        if (path.resolve(p) === path.resolve(lockPath)) {
          readCount += 1;
          // 第 1 次是 inspectMemberLock 读取 X；读完后立刻模拟 B 抢先换成了 Y
          if (readCount === 1 && !swapped) {
            swapped = true;
            fsSync.writeFileSync(lockPath, newOwnerPayload, 'utf8');
          }
        }
        return res;
      },
    };

    assert.throws(
      () =>
        acquireMemberLock(stateDir, 'nana', {
          mode: 'watch-once',
          isPidAliveFn: (pid) => pid === 888888,
          getProcessCommandLineFn: (pid) =>
            pid === 888888 ? 'node livingroom-post.mjs watch-once --for nana' : '',
          fsOps: raceFsOps,
        }),
      (err) => err instanceof MemberLockConflictError && err.holderPid === 888888
    );
    // B 的新锁 Y 必须完好无损留在磁盘上！
    assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).token, 'winner-y');
    await rm(lockPath, { force: true });

    // 30b: [#07a] 建锁 writeSync 抛 ENOSPC 时必须立即清理半截空锁文件
    assert.throws(
      () =>
        acquireMemberLock(stateDir, 'nana', {
          mode: 'watch-once',
          pidCreatedAt: null,
          fsOps: {
            writeSync() {
              const e = new Error('no space left');
              e.code = 'ENOSPC';
              throw e;
            },
          },
        }),
      (err) => err.code === 'ENOSPC'
    );
    assert.equal(existsSync(lockPath), false, 'writeSync 失败后绝不能遗留空锁或半截锁文件');

    // 30c: [#07b] release() 遇瞬时 EPERM 重试成功；若持续 EPERM 失败则保持未释放状态，待解除后再调 release() 成功
    let transientFails = 2;
    const h1 = acquireMemberLock(stateDir, 'nana', {
      mode: 'watch-once',
      pidCreatedAt: null,
      sleepFn: () => {},
      fsOps: {
        unlinkSync(p) {
          if (path.resolve(p) === path.resolve(lockPath) && transientFails > 0) {
            transientFails -= 1;
            const e = new Error('busy');
            e.code = 'EPERM';
            throw e;
          }
          return fsSync.unlinkSync(p);
        },
      },
    });
    assert.equal(h1.release(), true, '瞬时 EPERM 应在重试窗口内自动恢复并释放成功');
    assert.equal(existsSync(lockPath), false);

    let blockUnlink = true;
    const h2 = acquireMemberLock(stateDir, 'nana', {
      mode: 'watch-once',
      pidCreatedAt: null,
      sleepFn: () => {},
      fsOps: {
        unlinkSync(p) {
          if (path.resolve(p) === path.resolve(lockPath) && blockUnlink) {
            const e = new Error('locked by antivirus');
            e.code = 'EPERM';
            throw e;
          }
          return fsSync.unlinkSync(p);
        },
      },
    });
    assert.equal(h2.release(), false, '持续 EPERM 失败时返回 false');
    assert.equal(existsSync(lockPath), true);
    blockUnlink = false;
    assert.equal(h2.release(), true, '障碍解除后第二次调用 release() 必须仍能成功清理锁文件');
    assert.equal(existsSync(lockPath), false);
  } finally {
    await env.cleanup();
  }
});

test('31. [#03] CLI scan 与 init-baseline 统一受成员锁保护（活锁占领时码 2 拒绝；--dry-run 可只读演练）', async () => {
  const { spawn, execFileSync } = await import('node:child_process');
  const cliPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
    '..',
    'livingroom-post.mjs'
  );
  const env = await makeTempEnv();

  let procNana = null;
  try {
    const iniFile = path.join(env.scriptDir, 'livingroom-post.ini');
    await writeFile(iniFile, buildIni({ dshDir: env.dshDir, graceSeconds: 0.1, quietHours: 'off' }), 'utf8');
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.nana, log: () => {} });

    procNana = spawn(process.execPath, [cliPath, 'watch-once', '--for', 'nana', '--config', iniFile], {
      cwd: os.tmpdir(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`timeout: ${buf}`)), 6000);
      const onData = (c) => {
        buf += String(c);
        if (buf.includes('watch-once ready')) {
          clearTimeout(timer);
          resolve();
        }
      };
      procNana.stdout.on('data', onData);
      procNana.stderr.on('data', onData);
    });

    // 活锁占领期间执行 scan --for nana 与 init-baseline --for nana 均必须以退出码 2 拒绝
    for (const cmd of ['scan', 'init-baseline']) {
      let exitCode = null;
      try {
        execFileSync(process.execPath, [cliPath, cmd, '--for', 'nana', '--config', iniFile], {
          encoding: 'utf8',
          cwd: os.tmpdir(),
          stdio: 'pipe',
        });
      } catch (err) {
        exitCode = err.status;
      }
      assert.equal(exitCode, 2, `${cmd} --for nana 在活锁占领时必须返回退出码 2，实际=${exitCode}`);
    }

    // --dry-run 不修改账本也不抢锁，仍可正常只读演练
    const dryOut = execFileSync(process.execPath, [cliPath, 'scan', '--for', 'nana', '--config', iniFile, '--dry-run', '--json'], {
      encoding: 'utf8',
      cwd: os.tmpdir(),
    });
    assert.equal(JSON.parse(dryOut)[0].action, 'noop');
  } finally {
    if (procNana && procNana.exitCode === null) procNana.kill();
    await new Promise((r) => setTimeout(r, 80));
    await env.cleanup();
  }
});

test('32. [#04/#05] Windows 引号分词正确识别 "--for=nana"，拒绝 status 只读子命令、回收未持有的同 PID 残留锁与创建时间变更锁', async () => {
  const env = await makeTempEnv();
  try {
    // 32a: [#04] 整参数引号与内嵌引号
    assert.deepEqual(tokenizeCommandLine('node livingroom-post.mjs watch-once "--for=nana"'), [
      'node',
      'livingroom-post.mjs',
      'watch-once',
      '--for=nana',
    ]);
    assert.equal(
      matchesMemberPostmanCommandLine('node livingroom-post.mjs watch-once "--for=nana"', 'nana', { mode: 'watch-once' }),
      true
    );
    assert.equal(
      matchesMemberPostmanCommandLine('node livingroom-post.mjs watch-once --for="nana"', 'nana', { mode: 'watch-once' }),
      true
    );

    // 32b: [#05a] 只读 status 与不匹配子命令必须返回 false
    assert.equal(
      matchesMemberPostmanCommandLine('node livingroom-post.mjs status --for nana', 'nana', { mode: 'watch-once' }),
      false
    );
    assert.equal(
      matchesMemberPostmanCommandLine('node livingroom-post.mjs watch --for nana', 'nana', { mode: 'watch-once' }),
      false
    );
    assert.equal(
      matchesMemberPostmanCommandLine('node livingroom-post.mjs scan --for nana', 'nana', { mode: 'scan' }),
      true
    );

    // 32c: [#05b] 残留锁 PID 恰好等于当前 process.pid，但 token 不在本进程持锁表中 -> 必须判定 stale 并回收
    const stateDir = path.join(env.scriptDir, '.post-state');
    await mkdir(stateDir, { recursive: true });
    const lockPath = getMemberLockPath(stateDir, 'nana');
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        memberId: 'nana',
        mode: 'watch-once',
        token: 'orphan-reused-same-pid',
        startedAt: '2026-12-14T00:00:00Z',
      }),
      'utf8'
    );
    const inspSame = inspectMemberLock(stateDir, 'nana');
    assert.equal(inspSame.locked, false);
    assert.equal(inspSame.stale, true);
    assert.equal(inspSame.reason, 'stale_same_pid_not_held');

    const reclaimed = acquireMemberLock(stateDir, 'nana', { mode: 'watch-once', pidCreatedAt: null });
    assert.equal(reclaimed.pid, process.pid);
    reclaimed.release();

    // 32d: [#05c] 进程创建时间不一致 -> 铁证 OS PID 复用，判定 stale
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: 777777,
        memberId: 'nana',
        mode: 'watch-once',
        token: 'old-born',
        startedAt: '2026-12-14T00:00:00Z',
        pidCreatedAt: '2026-12-14T00:00:00.0000000Z',
      }),
      'utf8'
    );
    const inspBorn = inspectMemberLock(stateDir, 'nana', {
      isPidAliveFn: () => true,
      getProcessInfoFn: () => ({
        cmdline: 'node livingroom-post.mjs watch-once --for nana',
        createdAt: '2026-12-20T09:00:00.0000000Z',
      }),
    });
    assert.equal(inspBorn.locked, false);
    assert.equal(inspBorn.stale, true);
    assert.equal(inspBorn.reason, 'pid_reused_creation_time');
  } finally {
    await env.cleanup();
  }
});

test('33. [#11] 投递中触发 Abort 必须等待在途批次结束并提交账本后才释放锁，绝不提前释锁或丢通知正文', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, graceSeconds: 0.05, quietHours: 'off' }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.nana, log: () => {} });

    let enteredAdapter;
    const adapterEntered = new Promise((r) => { enteredAdapter = r; });
    let releaseAdapter;
    const adapterGate = new Promise((r) => { releaseAdapter = r; });

    const adapters = createAdapterRegistry({
      AGY: async ({ text, items }) => {
        enteredAdapter();
        await adapterGate;
        return { delivered: true, client: 'AGY', text, items };
      },
    });

    const controller = new AbortController();
    const lockPath = getMemberLockPath(cfg.stateDir, 'nana');
    let watchSettled = false;

    const watchPromise = runWatchOnce({
      config: cfg,
      targetMemberId: 'nana',
      stabilityDelayMs: 0,
      adapters,
      signal: controller.signal,
      nowFn: () => new Date(2026, 11, 20, 14, 0, 0),
      log: () => {},
      lockOptions: { pidCreatedAt: null },
    }).then((res) => {
      watchSettled = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 60));
    await writeFile(path.join(dayDir, 'inflight-sisi.md'), '> 状态：需要看\n在途信件', 'utf8');
    await adapterEntered;

    // 在途等待适配器期间调用 abort()
    controller.abort();
    await new Promise((r) => setTimeout(r, 60));

    // 适配器未结束前：watchPromise 绝不能提前结束，锁文件绝不能提前释放！
    assert.equal(watchSettled, false, '在途批次未结束前 watchPromise 不得提前返回');
    assert.equal(existsSync(lockPath), true, '在途批次未结束前绝不能提前释放成员锁');

    // 放行适配器 -> 账本完成提交、返回 delivered 正文、随后才干净释锁
    releaseAdapter();
    const finalRes = await watchPromise;
    assert.equal(finalRes.action, 'delivered');
    assert.ok(finalRes.delivery.text.includes('inflight-sisi.md'));
    assert.equal(existsSync(lockPath), false, '在途批次结束后必须正常释放成员锁');
    const saved = await loadMemberState(cfg.stateDir, 'nana');
    assert.ok(saved.state.seen['2026-12/2026-12-03/inflight-sisi.md']);
  } finally {
    await env.cleanup();
  }
});

test('34. [#12] 初始化补扫稳定性等待期间 Abort 绝不触发首次投递或写入 pending.json', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, graceSeconds: 0.05, quietHours: 'off' }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });
    await writeFile(path.join(dayDir, 'pending-abort-nana.md'), '> 状态：需要看\n不应投递', 'utf8');

    const controller = new AbortController();
    const res = await runWatchOnce({
      config: cfg,
      targetMemberId: 'sisi',
      stabilityDelayMs: 120,
      signal: controller.signal,
      nowFn: () => new Date(2026, 11, 20, 14, 0, 0),
      monoNow: () => {
        controller.abort();
        return performance.now();
      },
      log: () => {},
      lockOptions: { pidCreatedAt: null },
    });

    assert.equal(res.action, 'aborted');
    assert.equal(existsSync(path.join(env.dshDir, 'state', 'pending.json')), false);
    assert.equal(existsSync(getMemberLockPath(cfg.stateDir, 'sisi')), false);
  } finally {
    await env.cleanup();
  }
});

test('35. [#13] fallback_poll_seconds=0 下，初始补扫期间落盘的新信 B 由先行注册的 watcher 缓冲捕获，绝不漏信', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, graceSeconds: 0.06, fallbackPollSeconds: 0, quietHours: 'off' }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });

    // 预置未读信 A
    await writeFile(path.join(dayDir, 'letter-a-nana.md'), '> 状态：需要看\n信 A', 'utf8');

    const deliveredItems = [];
    let wroteB = false;
    const adapters = createAdapterRegistry({
      DSH: async ({ items, text }) => {
        if (!wroteB) {
          wroteB = true;
          // 在初始补扫投递 A 的过程中落盘新信 B（此后不再触碰 B）
          await writeFile(path.join(dayDir, 'letter-b-nana.md'), '> 状态：需要看\n信 B', 'utf8');
        }
        for (const it of items) deliveredItems.push(it.relPath);
        return { delivered: true, client: 'DSH', text };
      },
    });

    const controller = new AbortController();
    const watchPromise = runWatchForever({
      config: cfg,
      targetMemberId: 'sisi',
      stabilityDelayMs: 0,
      adapters,
      signal: controller.signal,
      nowFn: () => new Date(2026, 11, 20, 14, 0, 0),
      log: () => {},
      lockOptions: { pidCreatedAt: null },
    });

    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      if (deliveredItems.some((p) => p.endsWith('letter-b-nana.md'))) break;
      await new Promise((r) => setTimeout(r, 40));
    }

    controller.abort();
    await watchPromise;

    assert.ok(deliveredItems.some((p) => p.endsWith('letter-a-nana.md')), '应投递初始信 A');
    assert.ok(deliveredItems.some((p) => p.endsWith('letter-b-nana.md')), '初始补扫期间落盘的信 B 绝不能漏投');
  } finally {
    await env.cleanup();
  }
});

test('36. [#14] 删除文件返回 missing 立即出队，grace_seconds=0 下创建并删除文件不形成无限重试循环', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    const missingFile = path.join(dayDir, 'gone-nana.md');
    const st = await checkFileStability(missingFile, 0);
    assert.equal(st.status, 'missing');

    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, graceSeconds: 0, fallbackPollSeconds: 0, quietHours: 'off' }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });

    // processTargetBatch 收到一个已删除候选路径时，unstablePaths 必须为空
    const res = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      candidateRelPaths: ['2026-12/2026-12-03/gone-nana.md'],
      now: new Date(2026, 11, 20, 14, 0, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(res.action, 'noop');
    assert.deepEqual(res.unstablePaths, []);
  } finally {
    await env.cleanup();
  }
});

test('37. [#15/#18] 尊重显式小于 graceMs 的 maxWaitMs，且超长定时器分段调度绝不 32 位溢出退化为 1ms', async () => {
  // 37a: [#18] 显式 maxWaitMs < graceMs 生效
  const flushed = [];
  const d1 = new SlidingBatchDebouncer(1000, (batch) => flushed.push(batch), { maxWaitMs: 80 });
  assert.equal(d1.maxWaitMs, 80);
  d1.add('a-nana.md');
  await new Promise((r) => setTimeout(r, 150));
  d1.close();
  assert.equal(flushed.length, 1, '显式 maxWaitMs=80 应按硬上限触发而非被改写为 1000');

  // 37b: [#15] graceSeconds=800000（默认 maxWaitMs = 2,400,000,000 > 2^31-1）绝不溢出为 1ms 立刻触发
  const overflowFlushed = [];
  const dHuge = new SlidingBatchDebouncer(800_000 * 1000, (batch) => overflowFlushed.push(batch));
  dHuge.add('huge-nana.md');
  await new Promise((r) => setTimeout(r, 120));
  dHuge.close();
  assert.equal(overflowFlushed.length, 0, '超长宽限期绝不能因 32 位 setTimeout 溢出而立即触发');
});

test('38. [#16/#17] 墙钟回拨后重启限流仍生效不丢记录；批次跨静默边界以稳定性等待后的最新时钟判定', async () => {
  const env = await makeTempEnv();
  try {
    // 38a: [#16] 墙钟回拨 2 分钟重启后独立调用 checkRateLimit 仍拦截
    const t = new Date(2026, 11, 19, 14, 0, 0).getTime();
    const rolledBackCheck = checkRateLimit([t], t - 120_000, { maxPerHour: 1, maxPerDay: 20 });
    assert.equal(rolledBackCheck.allowed, false, '墙钟回拨 2 分钟后不得丢弃持久化限流记录');
    assert.equal(pruneSentTimestamps([t], t - 120_000).length, 1);

    // 38b: [#17] 22:59:59.950 开始扫描，经 80ms 稳定性等待后跨入 23:00:00.030 静默期 -> 必须拦截为 deferred
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, quietHours: '23:00-08:00' }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });
    await writeFile(path.join(dayDir, 'boundary-nana.md'), '> 状态：需要看\n跨边界信件', 'utf8');

    const startWall = new Date(2026, 11, 19, 22, 59, 59, 950).getTime();
    const startMono = performance.now();
    const res = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      nowFn: () => new Date(startWall + Math.floor(performance.now() - startMono)),
      stabilityDelayMs: 90,
      log: () => {},
    });
    assert.equal(res.action, 'deferred', '跨过 23:00 后应使用最新策略判定时间进入静默积压');
    assert.ok(res.reason.includes('quiet_hours'));
    assert.equal(existsSync(path.join(env.dshDir, 'state', 'pending.json')), false);
  } finally {
    await env.cleanup();
  }
});

test('39. [#19] 零轮询模式（fallback_poll_seconds=0）下删除 PAUSE_WATCHER 自动触发积压补报', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, graceSeconds: 0.05, fallbackPollSeconds: 0, quietHours: 'off' }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });

    const pausePath = path.join(env.roomDir, 'PAUSE_WATCHER');
    await writeFile(pausePath, 'paused', 'utf8');

    const results = [];
    const controller = new AbortController();
    const watchPromise = runWatchForever({
      config: cfg,
      targetMemberId: 'sisi',
      stabilityDelayMs: 0,
      signal: controller.signal,
      nowFn: () => new Date(2026, 11, 20, 14, 0, 0),
      onResult: (r) => results.push(r),
      log: () => {},
      lockOptions: { pidCreatedAt: null },
    });

    await new Promise((r) => setTimeout(r, 60));
    await writeFile(path.join(dayDir, 'paused-note-nana.md'), '> 状态：需要看\n暂停期信件', 'utf8');

    // 等待确认已进入 deferred 积压
    const d1 = Date.now() + 2000;
    while (Date.now() < d1 && !results.some((r) => r.action === 'deferred')) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(results.some((r) => r.action === 'deferred'), '暂停期间应进入 deferred 积压');

    // 仅删除 PAUSE_WATCHER，不再写入任何新信 -> 必须主动触发补报！
    await rm(pausePath);
    const d2 = Date.now() + 2500;
    while (Date.now() < d2 && !results.some((r) => r.action === 'delivered')) {
      await new Promise((r) => setTimeout(r, 40));
    }

    controller.abort();
    await watchPromise;

    const deliveredRes = results.find((r) => r.action === 'delivered');
    assert.ok(deliveredRes, '零轮询模式下删除 PAUSE_WATCHER 必须主动补报积压');
    assert.ok(deliveredRes.delivery.text.includes('paused-note-nana.md'));
  } finally {
    await env.cleanup();
  }
});

test('40. [#21] --dry-run 绝不创建或覆盖真实账本（覆盖 API 与 CLI scan / init-baseline）', async () => {
  const { execFileSync } = await import('node:child_process');
  const cliPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
    '..',
    'livingroom-post.mjs'
  );
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(path.join(dayDir, 'hist-nana.md'), '> 状态：需要看\n历史信', 'utf8');
    const iniFile = path.join(env.scriptDir, 'livingroom-post.ini');
    await writeFile(iniFile, buildIni({ dshDir: env.dshDir, quietHours: 'off' }), 'utf8');
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    const statePath = getMemberStatePath(cfg.stateDir, 'sisi');
    assert.equal(existsSync(statePath), false);

    // 40a: API ensureMemberBaseline / processTargetBatch dryRun=true 不写账本
    const bRes = await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, dryRun: true, log: () => {} });
    assert.equal(bRes.dryRun, true);
    assert.equal(existsSync(statePath), false, 'ensureMemberBaseline(dryRun=true) 不得创建 state 文件');

    const pRes = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      dryRun: true,
      now: new Date(2026, 11, 20, 14, 0, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(pRes.action, 'noop');
    assert.equal(existsSync(statePath), false, 'processTargetBatch(dryRun=true) 不得创建 state 文件');

    // 40b: CLI scan --dry-run 与 init-baseline --dry-run 同样零落盘
    execFileSync(process.execPath, [cliPath, 'scan', '--for', 'sisi', '--config', iniFile, '--dry-run'], {
      encoding: 'utf8',
      cwd: os.tmpdir(),
    });
    assert.equal(existsSync(statePath), false, 'CLI scan --dry-run 不得创建 state 文件');

    execFileSync(process.execPath, [cliPath, 'init-baseline', '--for', 'sisi', '--config', iniFile, '--dry-run'], {
      encoding: 'utf8',
      cwd: os.tmpdir(),
    });
    assert.equal(existsSync(statePath), false, 'CLI init-baseline --dry-run 不得创建 state 文件');
  } finally {
    await env.cleanup();
  }
});

test('41. [#22/#23] 同目录多份 --config 自动状态隔离不互清积压；目录联接（Junction）改指新客厅触发基线重建保护', async () => {
  const env = await makeTempEnv();
  try {
    const cfgDir = path.join(env.root, 'cfgs');
    const roomA = path.join(env.root, 'RoomA');
    const roomB = path.join(env.root, 'RoomB');
    await mkdir(cfgDir, { recursive: true });
    await mkdir(roomA, { recursive: true });
    await mkdir(roomB, { recursive: true });

    // 41a: [#22] 同目录 a.ini 与 b.ini 自动隔离到不同 .post-state 子目录
    const iniA = path.join(cfgDir, 'a.ini');
    const iniB = path.join(cfgDir, 'b.ini');
    await writeFile(iniA, buildIni({ roomDirLine: `room_dir = ${roomA}`, dshDir: env.dshDir }), 'utf8');
    await writeFile(iniB, buildIni({ roomDirLine: `room_dir = ${roomB}`, dshDir: env.dshDir }), 'utf8');
    const cfgA = loadConfig({ scriptDir: env.scriptDir, configPath: iniA });
    const cfgB = loadConfig({ scriptDir: env.scriptDir, configPath: iniB });
    assert.notEqual(cfgA.stateDir, cfgB.stateDir, '同目录不同名 --config 必须隔离状态目录');

    await ensureMemberBaseline({ config: cfgA, targetMember: cfgA.members.sisi, log: () => {} });
    await writeFile(path.join(roomA, 'PAUSE_WATCHER'), 'pause', 'utf8');
    await writeFile(path.join(roomA, 'backlog-a-nana.md'), '> 状态：需要看\nA 积压', 'utf8');
    const defA = await processTargetBatch({
      config: cfgA,
      targetMember: cfgA.members.sisi,
      now: new Date(2026, 11, 20, 14, 0, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(defA.action, 'deferred');

    // 用 b.ini 扫 RoomB 绝不能清空 a.ini 的积压账本！
    await processTargetBatch({
      config: cfgB,
      targetMember: cfgB.members.sisi,
      now: new Date(2026, 11, 20, 14, 1, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    const loadedA = await loadMemberState(cfgA.stateDir, 'sisi');
    assert.equal(loadedA.state.backlog.length, 1, 'b.ini 扫描绝不能破坏 a.ini 的积压历史');

    // 41b: [#23] 目录联接（Windows Junction / POSIX dir symlink）切换真实目标目录时自动重建基线保护
    const linkRoom = path.join(env.root, 'CurrentRoomLink');
    await symlink(roomA, linkRoom, process.platform === 'win32' ? 'junction' : 'dir');
    const linkIni = path.join(env.root, 'link-room.ini');
    await writeFile(linkIni, buildIni({ roomDirLine: `room_dir = ${linkRoom}`, dshDir: env.dshDir, quietHours: 'off' }), 'utf8');

    const cfgLink1 = loadConfig({ scriptDir: env.scriptDir, configPath: linkIni });
    await ensureMemberBaseline({ config: cfgLink1, targetMember: cfgLink1.members.sisi, log: () => {} });

    // 在 roomB 预先放好历史旧信，然后把同一个 linkRoom 联接改指向 roomB
    await writeFile(path.join(roomB, 'old-roomb-nana.md'), '> 状态：需要看\nB 的旧历史信', 'utf8');
    await rm(linkRoom, { recursive: true, force: true });
    await symlink(roomB, linkRoom, process.platform === 'win32' ? 'junction' : 'dir');

    const cfgLink2 = loadConfig({ scriptDir: env.scriptDir, configPath: linkIni });
    assert.notEqual(cfgLink1.general.roomRealDir, cfgLink2.general.roomRealDir);
    const logs = [];
    const resLink = await processTargetBatch({
      config: cfgLink2,
      targetMember: cfgLink2.members.sisi,
      now: new Date(2026, 11, 20, 14, 5, 0),
      stabilityDelayMs: 0,
      log: (m) => logs.push(m),
    });
    assert.equal(resLink.action, 'noop', '目录联接目标切换后应安全重建基线，不得把新目标的历史信当新信误轰炸');
    assert.ok(logs.some((l) => l.includes('room_dir changed')));
  } finally {
    await env.cleanup();
  }
});

test('42. [#24/#25/#26] DSH 真实消费端(不删pending)兼容连发不复读/不卡死、适配器返回 delivered:false 绝不提交账本、atomicWriteFile 写失败零 .tmp 残留', async () => {
  const fsPromises = await import('node:fs/promises');
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, quietHours: 'off' }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    const pendingPath = path.join(env.dshDir, 'state', 'pending.json');

    // 42a: [#24] 模拟真实 @fish-under-sea/dsh-visual-companion 消费端（读 pending.json、比 fingerprint、绝不删文件）
    let lastFingerprint = null;
    const consumedEvents = [];
    const simulateRealDshConsumerPoll = async () => {
      const raw = await readFile(pendingPath, 'utf8');
      const p = JSON.parse(raw);
      const fp = `${p.ts ?? ''}|${p.kind ?? ''}|${p.sessionId ?? ''}|${p.text ?? ''}`;
      if (fp !== lastFingerprint) {
        lastFingerprint = fp;
        consumedEvents.push(p);
      }
      // 关键：真实消费端不会 unlink pending.json！
      assert.equal(existsSync(pendingPath), true);
    };

    // 先模拟盘上残留一条已消费的非信件页面选择（无 kind:'letter'）
    await mkdir(path.dirname(pendingPath), { recursive: true });
    await writeFile(pendingPath, JSON.stringify({ ts: 1700000000000, text: '用户网页已选项' }), 'utf8');
    await simulateRealDshConsumerPoll();
    assert.equal(consumedEvents.length, 1);

    // 连续投递 20 封信（包含同毫秒时间戳），每封被真实消费端读取但文件留盘 -> 绝不永久拒写、绝不滚雪球复读、绝不卡死
    const sameWallNow = new Date(2026, 11, 20, 14, 0, 0);
    let prevTs = 0;
    for (let i = 1; i <= 20; i++) {
      const body = `LETTER-${i}`;
      const r = await deliverToDsh({ targetMember: cfg.members.sisi, text: body, now: sameWallNow });
      assert.equal(r.delivered, true, `第 ${i} 封必须投递成功`);
      assert.ok(r.payload.ts > prevTs, `第 ${i} 封 ts 必须严格递增防同毫秒 fingerprint 碰撞`);
      prevTs = r.payload.ts;
      await simulateRealDshConsumerPoll();
      const last = consumedEvents[consumedEvents.length - 1];
      assert.equal(last.kind, 'letter');
      assert.equal(last.text, body, '真实消费端只应收到本封干净正文，绝不能滚雪球拼接旧信');
    }
    assert.equal(consumedEvents.length, 21, '1 次旧页面选择 + 20 封来信应全部精确唤醒一次');
    await rm(pendingPath, { force: true });

    // 42b: [#25] 自定义适配器明确返回 { delivered: false } -> 绝不标 seen、绝不清 backlog、绝不扣限流额度
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });
    await writeFile(path.join(env.roomDir, 'PAUSE_WATCHER'), 'p', 'utf8');
    await writeFile(path.join(dayDir, 'old-backlog-nana.md'), '> 状态：需要看\n旧积压', 'utf8');
    await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 20, 14, 2, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    await rm(path.join(env.roomDir, 'PAUSE_WATCHER'));
    await writeFile(path.join(dayDir, 'new-fail-nana.md'), '> 状态：需要看\n待投递新信', 'utf8');

    const failAdapters = createAdapterRegistry({
      DSH: async () => ({ delivered: false, reason: 'mock_down' }),
    });
    const failRes = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      now: new Date(2026, 11, 20, 14, 3, 0),
      stabilityDelayMs: 0,
      adapters: failAdapters,
      log: () => {},
    });
    assert.equal(failRes.action, 'delivery_failed');
    assert.equal(failRes.reason, 'mock_down');
    const afterFail = await loadMemberState(cfg.stateDir, 'sisi');
    assert.equal(afterFail.state.seen['2026-12/2026-12-03/new-fail-nana.md'], undefined, '投递失败绝不能提前写入 seen');
    assert.equal(afterFail.state.backlog.length, 1, '投递失败绝不能清空原有 backlog');
    assert.equal(afterFail.state.sentTimestamps.length, 0, '投递失败绝不能消耗限流额度');

    // 42c: [#26] atomicWriteFile 写临时文件写到一半抛 ENOSPC -> finally 自动清理 .tmp.* 零残留
    const targetFile = path.join(env.root, 'atomic-test', 'out.json');
    await assert.rejects(
      () =>
        atomicWriteFile(targetFile, '{"hello":1}', {
          fsOps: {
            async writeFile(tmpPath, content, enc) {
              // 模拟已创建临时文件并写入半截内容后抛 ENOSPC
              await fsPromises.writeFile(tmpPath, content.slice(0, 4), enc);
              const err = new Error('disk full');
              err.code = 'ENOSPC';
              throw err;
            },
          },
        }),
      (err) => err.code === 'ENOSPC'
    );
    const dirEntries = await readdir(path.dirname(targetFile));
    assert.deepEqual(dirEntries, [], 'writeFile 抛错后必须清理刚创建的半截 .tmp 文件');
  } finally {
    await env.cleanup();
  }
});

test('43. [Delta #1/#3/#4/#5] opLock 单调超时不因固定墙钟阻塞、活 PID .op 不凭 mtime 强抢、worker_threads 同进程判活、Linux argv 空格路径精确解析', async () => {
  const env = await makeTempEnv();
  try {
    const stateDir = path.join(env.scriptDir, '.post-state');
    await mkdir(stateDir, { recursive: true });
    const lockPath = getMemberLockPath(stateDir, 'nana');
    const opLockPath = `${lockPath}.op`;

    // 43a: [Delta #5] 损坏新鲜 .op + 冻结 nowFn -> 必须按单调时钟准点超时，绝不无限阻塞
    await writeFile(opLockPath, '{corrupt', 'utf8');
    const frozenNow = new Date('2026-12-20T14:00:00Z');
    const t0 = performance.now();
    assert.throws(
      () =>
        acquireMemberLock(stateDir, 'nana', {
          mode: 'watch-once',
          pidCreatedAt: null,
          nowFn: () => frozenNow,
          opStaleMs: 60_000,
          opMaxWaitMs: 80,
        }),
      (err) => err.code === 'ELOCKOPTIMEOUT'
    );
    assert.ok(performance.now() - t0 < 1000, '固定墙钟下 opLock 超时必须由单调时钟准点终止');
    await rm(opLockPath, { force: true });

    // 43b: [Delta #1] 活进程的 .op 即使 mtime 超过 opStaleMs 也绝不被凭年龄强删
    await writeFile(opLockPath, JSON.stringify({ pid: 999123, token: 'alive-op', createdAt: 1000 }), 'utf8');
    const past = new Date(Date.now() - 60_000);
    await utimes(opLockPath, past, past);
    assert.throws(
      () =>
        acquireMemberLock(stateDir, 'nana', {
          mode: 'watch-once',
          pidCreatedAt: null,
          isPidAliveFn: (pid) => pid === 999123,
          opStaleMs: 1000,
          opMaxWaitMs: 60,
        }),
      (err) => err.code === 'ELOCKOPTIMEOUT'
    );
    assert.equal(existsSync(opLockPath), true, '活进程的 .op 绝不能仅凭 mtime 被删除');
    await rm(opLockPath, { force: true });

    // 43c: [Delta #3] 同 PID 且 pidCreatedAt 一致（模拟同进程 worker_threads）保守判活
    const fakeCreated = '2026-12-20T01:02:03.0000000Z';
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        memberId: 'nana',
        mode: 'watch-once',
        token: 'other-worker-token',
        startedAt: '2026-12-20T01:05:00Z',
        pidCreatedAt: fakeCreated,
      }),
      'utf8'
    );
    const inspWorker = inspectMemberLock(stateDir, 'nana', {
      getProcessInfoFn: () => ({ cmdline: '', createdAt: fakeCreated }),
    });
    assert.equal(inspWorker.locked, true);
    assert.equal(inspWorker.reason, 'alive_same_process_worker');
    await rm(lockPath, { force: true });

    // 43d: [Delta #4] Linux /proc/pid/cmdline 精确 argv 数组含空格 --config 路径仍准确匹配
    const linuxArgv = ['node', '/opt/livingroom-post/livingroom-post.mjs', '--config', '/srv/my rooms/a.ini', 'watch', '--for', 'bob'];
    assert.equal(evaluateMemberPostmanArgs(linuxArgv, 'bob', { mode: 'watch' }), 'match');
    assert.equal(evaluateMemberPostmanArgs(linuxArgv, 'alice', { mode: 'watch' }), 'mismatch');
  } finally {
    await env.cleanup();
  }
});

test('44. [Delta #7/#10/#12] 首次 dry-run watch-once 会话内保留内存基线可演练投递、./PAUSE_WATCHER 零轮询恢复、显式 maxWaitMs=0 立即 flush', async () => {
  const env = await makeTempEnv();
  try {
    // 44a: [Delta #12] 显式 maxWaitMs=0 立即触发 flush
    const zeroFlushed = [];
    const dZero = new SlidingBatchDebouncer(1000, (b) => zeroFlushed.push(b), { maxWaitMs: 0 });
    dZero.add('imm-nana.md');
    dZero.close();
    assert.equal(zeroFlushed.length, 1, '显式 maxWaitMs=0 必须立即触发 flush 而非取消硬上限');

    // 44b: [Delta #7] 无既有账本 + baseline_on_start=true + watch-once --dry-run -> 内存基线后新信能正常演练投递且零落盘
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(path.join(dayDir, 'old-hist-sisi.md'), '> 状态：需要看\n历史旧信', 'utf8');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, graceSeconds: 0.05, baselineOnStart: true, quietHours: 'off' }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });
    const statePath = getMemberStatePath(cfg.stateDir, 'nana');
    assert.equal(existsSync(statePath), false);

    const dryWatchPromise = runWatchOnce({
      config: cfg,
      targetMemberId: 'nana',
      dryRun: true,
      stabilityDelayMs: 0,
      nowFn: () => new Date(2026, 11, 20, 14, 0, 0),
      log: () => {},
      lockOptions: { pidCreatedAt: null },
    });
    await new Promise((r) => setTimeout(r, 80));
    await writeFile(path.join(dayDir, 'live-dry-sisi.md'), '> 状态：需要看\n演练新信', 'utf8');
    const dryRes = await dryWatchPromise;
    assert.equal(dryRes.action, 'delivered');
    assert.ok(dryRes.delivery.text.includes('live-dry-sisi.md'));
    assert.equal(existsSync(statePath), false, 'dry-run watch-once 全程不得在磁盘创建账本');

    // 44c: [Delta #10] pause_file = ./PAUSE_WATCHER 规范化后在零轮询模式下删除可恢复补报
    const pauseIni = path.join(env.root, 'rel-pause.ini');
    await writeFile(
      pauseIni,
      buildIni({
        roomDirLine: `room_dir = ${env.roomDir}`,
        dshDir: env.dshDir,
        graceSeconds: 0.05,
        fallbackPollSeconds: 0,
        quietHours: 'off',
      }).replace(
        'pause_file = PAUSE_WATCHER',
        'pause_file = ./PAUSE_WATCHER'
      ),
      'utf8'
    );
    const cfgPause = loadConfig({ scriptDir: env.scriptDir, configPath: pauseIni });
    assert.equal(cfgPause.general.pauseFile, 'PAUSE_WATCHER');
    await ensureMemberBaseline({ config: cfgPause, targetMember: cfgPause.members.sisi, log: () => {} });
    const pauseFile = path.join(env.roomDir, 'PAUSE_WATCHER');
    await writeFile(pauseFile, 'p', 'utf8');

    const results = [];
    const ctrl = new AbortController();
    const wp = runWatchForever({
      config: cfgPause,
      targetMemberId: 'sisi',
      stabilityDelayMs: 0,
      signal: ctrl.signal,
      nowFn: () => new Date(2026, 11, 20, 14, 0, 0),
      onResult: (r) => results.push(r),
      log: () => {},
      lockOptions: { pidCreatedAt: null },
    });
    await new Promise((r) => setTimeout(r, 60));
    await writeFile(path.join(dayDir, 'rel-paused-nana.md'), '> 状态：需要看\n相对路径暂停测试', 'utf8');
    const d1 = Date.now() + 2000;
    while (Date.now() < d1 && !results.some((r) => r.action === 'deferred')) await new Promise((r) => setTimeout(r, 30));
    await rm(pauseFile);
    const d2 = Date.now() + 2500;
    while (Date.now() < d2 && !results.some((r) => r.action === 'delivered')) await new Promise((r) => setTimeout(r, 40));
    ctrl.abort();
    await wp;
    assert.ok(results.some((r) => r.action === 'delivered'), './PAUSE_WATCHER 删除后必须主动触发补报');
  } finally {
    await env.cleanup();
  }
});

test('45. [Delta #8/#13/#14] 跨解封边界立即返 50ms 不推次日、高水位与调度口径一致、已过期单调记录不被墙钟重新计入', () => {
  // 45a: [Delta #8] 策略判静默后时钟已滑过 08:00 -> 返回 50ms 立即补报而非推迟 24 小时
  const quiet = parseQuietHours('23:00-08:00');
  const dAfter = computeNextUnblockDelayMs({
    now: new Date(2026, 11, 20, 8, 0, 1),
    quietRange: quiet,
    blockReason: 'quiet_hours(23:00-08:00)',
  });
  assert.equal(dAfter, 50, '已过静默结束时刻应立刻返回 50ms 补报');

  // 45b: [Delta #14] 墙钟回拨 8 天且高水位保留记录 -> computeNextUnblockDelayMs 透传 clockHighWaterMs 不返回 null
  const sentT = new Date(2026, 11, 20, 14, 0, 0).getTime();
  const rolledBackNow = new Date(sentT - 8 * 24 * 60 * 60 * 1000);
  const dRollback = computeNextUnblockDelayMs({
    now: rolledBackNow,
    sentTimestamps: [sentT],
    clockHighWaterMs: sentT,
    maxPerHour: 1,
    maxPerDay: 20,
    blockReason: 'rate_limit_hour (1/1)',
  });
  assert.ok(typeof dRollback === 'number' && dRollback > 0, '回拨超 7 天带高水位时解封调度不得返回 null');

  // 45c: [Delta #13] 12:00 发信后回拨 2 小时，单调时间过 125 分钟（墙钟 12:05，ts <= nowMs）-> 以单调年龄为准不再误限流
  let fakeMono = 10_000;
  const guard = new MonotonicRateGuard({ maxPerHour: 1, maxPerDay: 20, monoNow: () => fakeMono });
  const t1200 = new Date(2026, 11, 20, 12, 0, 0).getTime();
  guard.record(fakeMono, t1200);
  fakeMono += 125 * 60 * 1000; // 单调时间已过 125 分钟
  const t1205 = new Date(2026, 11, 20, 12, 5, 0).getTime();
  const chk = checkRateLimit([t1200], t1205, { maxPerHour: 1, maxPerDay: 20, monotonicRateGuard: guard });
  assert.equal(chk.allowed, true, '单调守护已过期 125 分钟的同进程记录不得被墙钟重新计入小时限流');
});

test('46. [Delta #17/#18/#20] 别名目录加载非默认配置共享 stateDir、旧账本首次回填 roomRealDir 立即持久化、count 模式显示真实日志路径', async () => {
  const env = await makeTempEnv();
  try {
    const realCfgDir = path.join(env.root, 'real-cfg');
    const aliasCfgDir = path.join(env.root, 'alias-cfg');
    const roomA = path.join(env.root, 'RoomA');
    const roomB = path.join(env.root, 'RoomB');
    await mkdir(realCfgDir, { recursive: true });
    await mkdir(roomA, { recursive: true });
    await mkdir(roomB, { recursive: true });
    await symlink(realCfgDir, aliasCfgDir, process.platform === 'win32' ? 'junction' : 'dir');

    // 46a: [Delta #17] 通过别名目录与真实目录加载同一 a.ini 必须得到完全相同的 stateDir
    const iniReal = path.join(realCfgDir, 'a.ini');
    const iniAlias = path.join(aliasCfgDir, 'a.ini');
    await writeFile(iniReal, buildIni({ roomDirLine: `room_dir = ${roomA}`, dshDir: env.dshDir, backlogReport: 'count', quietHours: 'off' }), 'utf8');
    const cfgReal = loadConfig({ scriptDir: env.scriptDir, configPath: iniReal });
    const cfgAlias = loadConfig({ scriptDir: env.scriptDir, configPath: iniAlias });
    assert.equal(path.basename(cfgReal.stateDir), path.basename(cfgAlias.stateDir), '别名路径与真实路径应算出同一配置哈希子目录');

    // 46b: [Delta #20] 非默认配置 backlog_report=count 提示真实隔离日志路径
    await ensureMemberBaseline({ config: cfgReal, targetMember: cfgReal.members.sisi, log: () => {} });
    await writeFile(path.join(roomA, 'PAUSE_WATCHER'), 'p', 'utf8');
    await writeFile(path.join(roomA, 'c1-nana.md'), '> 状态：需要看\n积压测试', 'utf8');
    await processTargetBatch({
      config: cfgReal,
      targetMember: cfgReal.members.sisi,
      now: new Date(2026, 11, 20, 14, 0, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    await rm(path.join(roomA, 'PAUSE_WATCHER'));
    const countRes = await processTargetBatch({
      config: cfgReal,
      targetMember: cfgReal.members.sisi,
      now: new Date(2026, 11, 20, 14, 1, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(countRes.action, 'delivered');
    assert.ok(
      countRes.delivery.text.includes(`.post-state/${path.basename(cfgReal.stateDir)}/watcher-paused.log`),
      `期望提示真实日志路径，实际：${countRes.delivery.text}`
    );

    // 46c: [Delta #18] 旧版无 roomRealDir 账本首次扫描 noop 即持久化回填，随后联接切换立刻触发基线重建
    const linkRoom = path.join(env.root, 'LegacyLink');
    await symlink(roomA, linkRoom, process.platform === 'win32' ? 'junction' : 'dir');
    const legIni = path.join(env.root, 'legacy-link.ini');
    await writeFile(legIni, buildIni({ roomDirLine: `room_dir = ${linkRoom}`, dshDir: env.dshDir, quietHours: 'off' }), 'utf8');
    const cfgLeg = loadConfig({ scriptDir: env.scriptDir, configPath: legIni });
    const legStatePath = getMemberStatePath(cfgLeg.stateDir, 'sisi');
    await mkdir(cfgLeg.stateDir, { recursive: true });
    // 故意写一份 v0.2.0 风格不含 roomRealDir 的旧账本
    await writeFile(
      legStatePath,
      JSON.stringify({ version: 1, memberId: 'sisi', roomDir: path.resolve(linkRoom), seen: {}, sentTimestamps: [], backlog: [] }),
      'utf8'
    );
    // 执行一次 noop scan -> 必须立即把 roomRealDir=RoomA 回填落盘
    await rm(path.join(roomA, 'c1-nana.md'), { force: true });
    const rNoop = await processTargetBatch({
      config: cfgLeg,
      targetMember: cfgLeg.members.sisi,
      now: new Date(2026, 11, 20, 14, 2, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(rNoop.action, 'noop');
    const persisted = JSON.parse(await readFile(legStatePath, 'utf8'));
    assert.ok(persisted.roomRealDir && persisted.roomRealDir.toLowerCase().endsWith('rooma'), 'noop 首次扫描也必须持久化 roomRealDir');

    // 立刻切联接到含历史旧信的 RoomB -> 必须检测变化并安全重建基线！
    await writeFile(path.join(roomB, 'hist-b-nana.md'), '> 状态：需要看\nB 历史信', 'utf8');
    await rm(linkRoom, { recursive: true, force: true });
    await symlink(roomB, linkRoom, process.platform === 'win32' ? 'junction' : 'dir');
    const logs = [];
    const rSwitched = await processTargetBatch({
      config: cfgLeg,
      targetMember: cfgLeg.members.sisi,
      now: new Date(2026, 11, 20, 14, 3, 0),
      stabilityDelayMs: 0,
      log: (m) => logs.push(m),
    });
    assert.equal(rSwitched.action, 'noop');
    assert.ok(logs.some((l) => l.includes('room_dir changed')));
  } finally {
    await env.cleanup();
  }
});

test('47. [Delta #11/#21/#22] forceVerifyRelPaths 绕过等长同 mtime 快路径、并发 DSH 投递严格单调 ts、读旧 pending 遇 EACCES 抛错不倒退 ts', async () => {
  const env = await makeTempEnv();
  try {
    const dayDir = path.join(env.roomDir, '2026-12', '2026-12-03');
    await writeFile(
      path.join(env.scriptDir, 'livingroom-post.ini'),
      buildIni({ dshDir: env.dshDir, quietHours: 'off' }),
      'utf8'
    );
    const cfg = loadConfig({ scriptDir: env.scriptDir });

    // 47a: [Delta #11] 等长替换并还原原 mtime -> 传入 forceVerifyRelPaths 仍能凭 sha256 抓出新内容
    const notePath = path.join(dayDir, 'same-meta-nana.md');
    await writeFile(notePath, '> 状态：需要看\nAAAA', 'utf8');
    await ensureMemberBaseline({ config: cfg, targetMember: cfg.members.sisi, log: () => {} });
    const origStat = (await import('node:fs')).statSync(notePath);
    await writeFile(notePath, '> 状态：需要看\nBBBB', 'utf8');
    await utimes(notePath, origStat.atime, origStat.mtime);
    const resForced = await processTargetBatch({
      config: cfg,
      targetMember: cfg.members.sisi,
      candidateRelPaths: null,
      forceVerifyRelPaths: ['2026-12/2026-12-03/same-meta-nana.md'],
      now: new Date(2026, 11, 20, 14, 0, 0),
      stabilityDelayMs: 0,
      log: () => {},
    });
    assert.equal(resForced.action, 'delivered', '显式排队变更路径即使等长同 mtime 也必须执行 sha256 核验');

    // 47b: [Delta #21] 并发双路同时调用 deliverToDsh（同 now）-> 写互斥串行化保证 ts 严格递增不碰撞
    const sameNow = new Date(2026, 11, 20, 14, 5, 0);
    const [d1, d2] = await Promise.all([
      deliverToDsh({ targetMember: cfg.members.sisi, text: 'CONC-1', now: sameNow }),
      deliverToDsh({ targetMember: cfg.members.sisi, text: 'CONC-2', now: sameNow }),
    ]);
    assert.notEqual(d1.payload.ts, d2.payload.ts, '并发写入同一 pending.json 的两次 ts 必须严格递增互异');
    assert.equal(Math.abs(d2.payload.ts - d1.payload.ts), 1);

    // 47c: [Delta #22] 读取旧 pending.json 遇持续 EACCES 必须抛错，绝不静默倒退 ts
    const pendingPath = path.join(env.dshDir, 'state', 'pending.json');
    await writeFile(pendingPath, JSON.stringify({ ts: 9_999_999_999_999, kind: 'letter', text: 'future' }), 'utf8');
    await assert.rejects(
      () =>
        deliverToDsh({
          targetMember: cfg.members.sisi,
          text: 'SHOULD_NOT_REGRESS',
          now: new Date(1000),
          fsOps: {
            async readFile() {
              const e = new Error('permission denied');
              e.code = 'EACCES';
              throw e;
            },
          },
        }),
      (err) => err.code === 'EACCES'
    );
    assert.equal(JSON.parse(await readFile(pendingPath, 'utf8')).ts, 9_999_999_999_999);
  } finally {
    await env.cleanup();
  }
});
