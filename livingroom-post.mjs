#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './lib/config.mjs';
import { acquireMemberLocks } from './lib/lock.mjs';
import {
  ensureMemberBaseline,
  processTargetBatch,
  runWatchOnce,
  runWatchForever,
  inspectStatus,
  selectTargetMembers,
  printStartupBanner,
} from './lib/engine.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function parseCliArgs(argv) {
  const positional = [];
  const flags = {
    forMember: null,
    config: null,
    dryRun: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      flags.help = true;
    } else if (a === '--dry-run') {
      flags.dryRun = true;
    } else if (a === '--json') {
      flags.json = true;
    } else if (a === '--for') {
      flags.forMember = argv[++i] || null;
    } else if (a.startsWith('--for=')) {
      flags.forMember = a.slice('--for='.length);
    } else if (a === '--config') {
      flags.config = argv[++i] || null;
    } else if (a.startsWith('--config=')) {
      flags.config = a.slice('--config='.length);
    } else if (a.startsWith('-')) {
      throw new Error(`未知参数：${a}`);
    } else {
      positional.push(a);
    }
  }

  return { command: positional[0] || 'help', flags };
}

function printHelp() {
  console.log(`livingroom-post —— 客厅自动小邮差（零外部依赖 · AGY / DSH 双端实测）

用法：
  node livingroom-post.mjs <command> [options]

命令：
  init-baseline [--for <id>]          仅扫描现有客厅条子建基线，绝不推送
  scan          [--for <id>]          执行一次增量补扫并投递（含积压补报）
  watch-once    --for <id>            AGY 一次性守望：抓到一批新信即打印清单并优雅退出
  watch         [--for <id>]          DSH/常驻守望：持续监听变动并自动投递
  status        [--for <id>]          只读体检：查看绝对路径、基线、积压与未读新条

选项：
  --for <id>        指定接收成员（对应 ini 里的 [member.<id>]）
  --config <path>   指定自定义 ini 路径（默认强制检查脚本同目录 livingroom-post.ini）
  --dry-run         演练模式：不写 pending.json、不改账本
  --json            以 JSON 格式输出结果（适用于 scan / watch-once / status）
  -h, --help        显示帮助信息`);
}

async function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  if (flags.help || command === 'help') {
    printHelp();
    return;
  }

  const config = loadConfig({
    scriptDir: SCRIPT_DIR,
    configPath: flags.config || undefined,
  });

  const log = flags.json ? (...args) => console.error(...args) : console.log;

  if (command === 'init-baseline') {
    const targets = selectTargetMembers(config, flags.forMember);
    const lockHandle = !flags.dryRun
      ? acquireMemberLocks(
          config.stateDir,
          targets.map((t) => t.id),
          { mode: 'init-baseline', log }
        )
      : null;
    try {
      printStartupBanner(config, targets, log);
      const out = [];
      for (const targetMember of targets) {
        const res = await ensureMemberBaseline({
          config,
          targetMember,
          log,
          forceRebuild: true,
          dryRun: flags.dryRun,
        });
        out.push({ id: targetMember.id, baselineCount: res.count, dryRun: flags.dryRun });
      }
      if (flags.json) console.log(JSON.stringify(out, null, 2));
    } finally {
      if (lockHandle) lockHandle.release();
    }
    return;
  }

  if (command === 'status') {
    const report = await inspectStatus({ config, targetMemberId: flags.forMember });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(`room_dir:    ${report.roomDir}  (${report.roomDirRaw})`);
    console.log(`state_dir:   ${report.stateDir}`);
    console.log(`enabled:     ${report.enabled} | pause_file: ${report.pausedByFile} | quiet_hours: ${report.quietHours} (now=${report.inQuietHours})`);
    for (const m of report.members) {
      const lockLabel = m.lock?.locked
        ? `active(pid=${m.lock.pid ?? '?'})`
        : m.lock?.stale
          ? `stale(pid=${m.lock.pid ?? '?'})`
          : 'idle';
      console.log(
        `- [${m.id}] client=${m.client} suffix=${m.suffix} baseline=${m.baselineExists} ` +
        `seen=${m.seenCount} backlog=${m.backlogCount} unread=${m.unreadOnDisk.length} ` +
        `rate(h/d)=${m.rateHour} / ${m.rateDay} lock=${lockLabel}`
      );
      for (const u of m.unreadOnDisk) console.log(`    unread:  ${u}`);
      for (const b of m.backlog) console.log(`    backlog: ${b.relPath} (${b.detectedTime}, ${b.reason})`);
    }
    return;
  }

  if (command === 'scan') {
    const targets = selectTargetMembers(config, flags.forMember);
    const lockHandle = !flags.dryRun
      ? acquireMemberLocks(
          config.stateDir,
          targets.map((t) => t.id),
          { mode: 'scan', log }
        )
      : null;
    try {
      printStartupBanner(config, targets, log);
      const results = [];
      for (const targetMember of targets) {
        const res = await processTargetBatch({
          config,
          targetMember,
          candidateRelPaths: null,
          dryRun: flags.dryRun,
          log,
        });
        results.push(res);
        if (!flags.json && res.action === 'delivered' && targetMember.client === 'AGY') {
          console.log('\n' + res.delivery.text + '\n');
        }
      }
      if (flags.json) console.log(JSON.stringify(results, null, 2));
    } finally {
      if (lockHandle) lockHandle.release();
    }
    return;
  }

  if (command === 'watch-once') {
    if (!flags.forMember) {
      throw new Error('watch-once 必须通过 --for <memberId> 指定接收成员（例如 --for bob）');
    }
    const controller = new AbortController();
    const onSig = () => controller.abort();
    process.once('SIGINT', onSig);
    process.once('SIGTERM', onSig);

    const res = await runWatchOnce({
      config,
      targetMemberId: flags.forMember,
      dryRun: flags.dryRun,
      signal: controller.signal,
      log,
    });

    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.action === 'delivered' && res.delivery?.text) {
      console.log('\n' + res.delivery.text + '\n');
    }
    return;
  }

  if (command === 'watch') {
    const controller = new AbortController();
    const onSig = () => {
      log('\n[livingroom-post] 收到退出信号，正在优雅关闭...');
      controller.abort();
    };
    process.once('SIGINT', onSig);
    process.once('SIGTERM', onSig);

    await runWatchForever({
      config,
      targetMemberId: flags.forMember,
      dryRun: flags.dryRun,
      signal: controller.signal,
      log,
    });
    return;
  }

  throw new Error(`未知命令：${command}（使用 --help 查看可用命令）`);
}

main().catch((err) => {
  if (err && err.code === 'ELOCKED') {
    console.error(`[livingroom-post LOCKED] ${err.message}`);
    process.exit(2);
  }
  console.error(`[livingroom-post ERROR] ${err.message}`);
  process.exit(1);
});
