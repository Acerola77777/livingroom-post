/**
 * 零外部依赖 .ini 解析器
 * 支持 [section]、整行与行尾注释（; / #）、引号值与类型解析助手
 */

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && (ch === ';' || ch === '#')) {
      if (i === 0 || /\s/.test(raw[i - 1])) {
        return raw.slice(0, i).trim();
      }
    }
  }
  return raw.trim();
}

function unquote(val) {
  if (val.length >= 2) {
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      return val.slice(1, -1);
    }
  }
  return val;
}

export function parseIni(text) {
  const clean = text.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/);
  const result = Object.create(null);
  let currentSection = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const trimmed = lines[idx].trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) {
      continue;
    }

    if (trimmed.startsWith('[')) {
      const stripped = stripInlineComment(trimmed);
      if (!stripped.endsWith(']')) {
        throw new Error(`INI 语法错误（第 ${lineNo} 行）：节标题缺少右括号 -> ${trimmed}`);
      }
      const sectionName = stripped.slice(1, -1).trim();
      if (!sectionName) {
        throw new Error(`INI 语法错误（第 ${lineNo} 行）：空的节标题`);
      }
      if (!Object.prototype.hasOwnProperty.call(result, sectionName)) {
        result[sectionName] = Object.create(null);
      }
      currentSection = result[sectionName];
      continue;
    }

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) {
      throw new Error(`INI 语法错误（第 ${lineNo} 行）：缺少 '=' -> ${trimmed}`);
    }
    if (!currentSection) {
      throw new Error(`INI 语法错误（第 ${lineNo} 行）：键值对必须位于 [section] 之下 -> ${trimmed}`);
    }

    const key = trimmed.slice(0, eqIdx).trim();
    if (!key) {
      throw new Error(`INI 语法错误（第 ${lineNo} 行）：键名不能为空`);
    }
    const rawVal = trimmed.slice(eqIdx + 1);
    const val = unquote(stripInlineComment(rawVal));
    currentSection[key] = val;
  }

  return result;
}

export function parseBool(val, defaultValue) {
  if (val === undefined || val === null || val === '') return defaultValue;
  const s = String(val).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  throw new Error(`无效的布尔配置值：${val}`);
}

export function parseNonNegativeNumber(val, defaultValue, fieldName) {
  if (val === undefined || val === null || val === '') return defaultValue;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`配置项 ${fieldName} 必须为非负数字，当前为：${val}`);
  }
  return n;
}

export function parsePositiveInt(val, defaultValue, fieldName) {
  if (val === undefined || val === null || val === '') return defaultValue;
  const n = Number(val);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`配置项 ${fieldName} 必须为正整数，当前为：${val}`);
  }
  return n;
}

export function parseCsvList(val, defaultList = []) {
  if (val === undefined || val === null || String(val).trim() === '') {
    return [...defaultList];
  }
  return String(val)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
