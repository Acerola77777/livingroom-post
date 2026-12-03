import path from 'node:path';
import { atomicWriteFile, formatLocalTimestamp } from './state.mjs';

export function formatNotificationText({
  targetMember,
  items = [],
  backlog = [],
  backlogReport = 'filenames',
  roomDir,
  now = new Date(),
}) {
  const lines = [];

  if (backlog.length > 0) {
    if (backlogReport === 'count') {
      lines.push(`【暂停/静默期间积压 ${backlog.length} 条，详情见 .post-state/watcher-paused.log】`);
    } else {
      lines.push(`【暂停/静默期间积压 ${backlog.length} 条】`);
      for (const b of backlog) {
        const timePart = b.detectedTime || b.detectedAt || '';
        const reasonPart = b.reason ? ` · ${b.reason}` : '';
        lines.push(`- ${b.relPath}（${timePart}${reasonPart}）`);
      }
    }
  }

  const tsStr = formatLocalTimestamp(now);
  if (items.length > 0) {
    lines.push(`【自动传信 · ${tsStr}】客厅（${roomDir}）有 ${items.length} 条新信给 ${targetMember.id}：`);
    for (const item of items) {
      const tag = item.priority === 'urgent' ? ' · 紧急' : '';
      lines.push(`- ${item.relPath}（作者：${item.authorId}${tag}）`);
    }
  } else if (backlog.length > 0) {
    lines.push(`【自动传信 · ${tsStr}】静默/暂停已解除，请查看上方积压条子（客厅：${roomDir}）。`);
  }

  lines.push('（由 livingroom-post 自动投递，请查看后按需回复）');
  return lines.join('\n');
}

/**
 * DSH 适配器：向 dsh_companion_dir/state/pending.json 无锁原子写入（.tmp + rename）
 * 严格遵循 @fish-under-sea/dsh-visual-companion 源码字段：ts / text / sessionId
 */
export async function deliverToDsh({ targetMember, text, now = new Date(), dryRun = false }) {
  if (!targetMember.dshCompanionDir) {
    throw new Error(
      `成员 [member.${targetMember.id}] 使用 client = DSH，但未配置 dsh_companion_dir` +
      `（请填写 @fish-under-sea/dsh-visual-companion 绑定的目录路径）`
    );
  }
  const pendingPath = path.join(targetMember.dshCompanionDir, 'state', 'pending.json');
  const payload = {
    ts: now.getTime(),
    text,
  };
  if (targetMember.dshSessionId) {
    payload.sessionId = targetMember.dshSessionId;
  }

  if (!dryRun) {
    await atomicWriteFile(pendingPath, JSON.stringify(payload, null, 2) + '\n');
  }
  return {
    delivered: true,
    dryRun,
    client: 'DSH',
    targetId: targetMember.id,
    pendingPath,
    payload,
    text,
  };
}

/**
 * AGY 适配器：结构化输出唤醒文本（供 watch-once 优雅退出后由宿主唤醒主窗）
 */
export async function deliverToAgy({ targetMember, text, items, backlog, now = new Date(), dryRun = false }) {
  return {
    delivered: true,
    dryRun,
    client: 'AGY',
    targetId: targetMember.id,
    ts: now.getTime(),
    items,
    backlog,
    text,
  };
}

export function createAdapterRegistry(customAdapters = {}) {
  const builtIn = {
    DSH: deliverToDsh,
    AGY: deliverToAgy,
  };
  const merged = { ...builtIn };
  for (const [k, fn] of Object.entries(customAdapters)) {
    merged[k.toUpperCase()] = fn;
  }
  return merged;
}

export async function dispatchNotification({
  adapters,
  targetMember,
  items,
  backlog,
  backlogReport,
  roomDir,
  now = new Date(),
  dryRun = false,
}) {
  const clientKey = targetMember.client.toUpperCase();
  const fn = adapters[clientKey];
  if (!fn) {
    throw new Error(
      `不支持的客户端类型 "${targetMember.client}"（成员：${targetMember.id}）。\n` +
      `livingroom-post 内置仅实测并支持 AGY 与 DSH；如需接入其他客户端，请按 lib/adapters.mjs 接口自行扩写。`
    );
  }
  const text = formatNotificationText({
    targetMember,
    items,
    backlog,
    backlogReport,
    roomDir,
    now,
  });
  return await fn({ targetMember, text, items, backlog, roomDir, now, dryRun });
}
