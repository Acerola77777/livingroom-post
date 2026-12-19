import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';

import { parseIni } from '../lib/ini.mjs';
import { loadConfig } from '../lib/config.mjs';
import { parseEnvelopePriority, matchAuthorBySuffix, matchesIgnorePattern } from '../lib/matcher.mjs';
import { parseQuietHours, isInQuietHours, MonotonicRateGuard } from '../lib/quiet.mjs';
import {
  MemberLockConflictError,
  getMemberLockPath,
  matchesMemberPostmanCommandLine,
  inspectMemberLock,
  acquireMemberLock,
  acquireMemberLocks,
} from '../lib/lock.mjs';
import { createAdapterRegistry, deliverToDsh } from '../lib/adapters.mjs';
import {
  walkRoomFiles,
  ensureMemberBaseline,
  processTargetBatch,
  SlidingBatchDebouncer,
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
fallback_poll_seconds = 0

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
    // 3a: 不写 room_dir -> 默认 scriptDir
    await writeFile(path.join(env.scriptDir, 'livingroom-post.ini'), buildIni({ roomDirLine: '; room_dir =' }), 'utf8');
    const cfgDefault = loadConfig({ scriptDir: env.scriptDir });
    assert.equal(cfgDefault.general.roomDir, path.resolve(env.scriptDir));
    assert.equal(cfgDefault.stateDir, path.join(path.resolve(env.scriptDir), '.post-state'));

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
      pid: process.pid,
      isAliveFn: () => true,
      getCmdlineFn: fakeAliveCmd,
    });
    try {
      const inspectSlash = inspectMemberLock(stateDir, 'a/b', {
        isAliveFn: () => true,
        getCmdlineFn: fakeAliveCmd,
      });
      assert.equal(inspectSlash.locked, false);
      assert.equal(inspectSlash.stale, false, 'a/b 绝不能把活着的 a:b 锁误判为 stale');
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


