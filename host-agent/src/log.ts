/**
 * One line per event, journald-friendly: a `<N>` syslog priority prefix (which journald
 * reads from a service's standard output) and `key=value` fields after the message.
 *
 * Two rules every line obeys, whatever it carries:
 *
 *   - Never the token. The token is only ever placed in an `Authorization` header, and
 *     every line is passed through `redact` anyway, so a token that reaches a message by
 *     some path nobody foresaw is still not written.
 *   - Nothing can forge a line. Text from the platform or from the container engine is
 *     not ours; control characters are replaced and every value is cut to a length, so a
 *     value with a newline in it cannot write a second, fake line into the journal.
 */

export type Level = 'error' | 'warn' | 'info' | 'debug';

const PRIORITY: Record<Level, number> = { error: 3, warn: 4, info: 6, debug: 7 };

export type Fields = Readonly<Record<string, string | number | boolean | null | undefined>>;

export type Logger = {
  error(message: string, fields?: Fields): void;
  warn(message: string, fields?: Fields): void;
  info(message: string, fields?: Fields): void;
  debug(message: string, fields?: Fields): void;
};

/** Any host token, whole or in part, becomes `wh_…`. */
export function redact(text: string): string {
  return text.replace(/wh_[0-9A-Za-z]{3,}/g, 'wh_…');
}

/** Printable ASCII and nothing else, at most `max` characters. */
export function clean(text: string, max = 200): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += code >= 0x20 && code < 0x7f ? char : '?';
    if (out.length >= max) return `${out}…`;
  }
  return out;
}

function value(raw: string | number | boolean | null): string {
  if (raw === null) return 'null';
  if (typeof raw !== 'string') return String(raw);
  const text = clean(raw);
  return /^[A-Za-z0-9_.:/@+-]*$/.test(text) && text !== '' ? text : JSON.stringify(text);
}

export function format(level: Level, message: string, fields: Fields = {}): string {
  const parts = [`<${String(PRIORITY[level])}>${clean(message, 300)}`];
  for (const [key, raw] of Object.entries(fields)) {
    if (raw === undefined) continue;
    parts.push(`${key}=${value(raw)}`);
  }
  return redact(parts.join(' '));
}

export function createLogger(
  write: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  },
  options: { readonly debug?: boolean } = {},
): Logger {
  const emit = (level: Level) => (message: string, fields?: Fields) => {
    if (level === 'debug' && options.debug !== true) return;
    write(format(level, message, fields));
  };
  return { error: emit('error'), warn: emit('warn'), info: emit('info'), debug: emit('debug') };
}

/** A logger that keeps its lines, for tests and for `status`. */
export function memoryLogger(): Logger & { readonly lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger((line) => lines.push(line), { debug: true });
  return { ...logger, lines };
}
