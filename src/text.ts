import { stdout } from 'node:process';

/**
 * What goes to a terminal. Names come from folders and files of repos nobody has read yet, and
 * a control character in one of them can retitle the window or rewrite a line: it is shown as
 * an escape instead. The styles of the program travel as private characters, so they are the
 * only ones that become real sequences.
 */
const STYLES: Record<string, string> = { '\ue000': '\x1b[0m', '\ue001': '\x1b[1m', '\ue002': '\x1b[2m', '\ue003': '\x1b[32m', '\ue004': '\x1b[33m' };
const style = (mark: string) => (s: string) => `${mark}${s}\ue000`;
export const B = style('\ue001');
export const DIM = style('\ue002');
export const GREEN = style('\ue003');
export const YELLOW = style('\ue004');

/** `color` is decided by stdout, also for stderr: the two are the same terminal or neither is. */
export function printable(s: string, color = Boolean(stdout.isTTY)): string {
  return s
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
    .replace(/[\ue000-\ue004]/g, (m) => (color ? STYLES[m] : ''));
}

/** A name on one line: a line break inside it would look like a line of the program. */
export const oneLine = (s: string): string => s.replace(/\n/g, '\\n').replace(/\t/g, '\\t');

/** JSON already escapes the first 32 control characters, but not the second block of them. */
export const json = (v: unknown): string => JSON.stringify(v, null, 2).replace(/[\x7f-\x9f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

export const say = (s: string): void => { console.log(printable(s)); };
export const complain = (s: string): void => { console.error(printable(s)); };
