import { abortReason, timeoutValue, withSignal, type WaitOptions } from '../utils.ts';
import { TimeoutError, UnsupportedError } from '../errors.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access } from 'node:fs/promises';
import { join } from 'node:path';

/** Process-wide Linux defaults, inherited by renderers and all Worker processes at startup. */
export interface NativeEnvironment {
  timezone: string;
  locale: string;
}
/** A language-region tag, the form of glibc locale names (fr-FR for fr_FR.UTF-8). */
function nativeLocale(value: unknown): string {
  let locale: string | undefined;
  try {
    locale = typeof value === 'string' ? Intl.getCanonicalLocales(value)[0] : undefined;
  } catch {}
  if (!locale || !/^[a-z]{2,3}-[A-Z]{2}$/.test(locale))
    throw new TypeError('Use a language-region locale such as fr-FR');
  return locale;
}
/** @internal Validate before launching. */
export function nativeEnvironment(
  value: NativeEnvironment,
  platform = process.platform,
): NativeEnvironment {
  if (platform !== 'linux')
    throw new UnsupportedError('Native environment configuration requires Linux');
  if (typeof value.timezone !== 'string' || !/^[A-Za-z0-9_+\-/]+$/.test(value.timezone))
    throw new TypeError('Use an IANA timezone');
  // Intl rejects unknown zones. The name itself is kept: Node reports some current names by
  // legacy aliases (Europe/Kyiv as Europe/Kiev), which newer tzdata ships only as an option.
  new Intl.DateTimeFormat('en', { timeZone: value.timezone });
  return { timezone: value.timezone, locale: nativeLocale(value.locale) };
}
/** @internal Only the child's environment is changed; the Node host remains untouched. */
export function nativeVariables(value: NativeEnvironment): NodeJS.ProcessEnv {
  const lang = value.locale.replaceAll('-', '_') + '.UTF-8';
  return { TZ: value.timezone, LANG: lang, LANGUAGE: value.locale, LC_ALL: lang };
}
/** @internal Refuse missing host data instead of silently falling back to C/UTC. */
export async function checkNativeHost(value: NativeEnvironment, wait: WaitOptions): Promise<void> {
  const timeout = timeoutValue(wait.timeout ?? 10000);
  if (wait.signal?.aborted) throw abortReason(wait.signal);
  try {
    await access(join('/usr/share/zoneinfo', value.timezone));
  } catch (error) {
    throw new UnsupportedError(`No timezone data for ${value.timezone} in /usr/share/zoneinfo`, {
      cause: error,
    });
  }
  let stdout: string;
  const deadline = AbortSignal.timeout(Math.ceil(timeout));
  try {
    ({ stdout } = await promisify(execFile)('locale', ['-a'], {
      signal: withSignal(wait, deadline).signal,
      maxBuffer: 1024 * 1024,
    }));
  } catch (error) {
    if (wait.signal?.aborted) throw abortReason(wait.signal);
    if (deadline.aborted) throw new TimeoutError('Listing Linux locales timed out');
    throw new UnsupportedError('Could not list Linux locales with locale -a', { cause: error });
  }
  const normalize = (s: string) => s.trim().toLowerCase().replaceAll('-', '');
  const wanted = normalize(nativeVariables(value).LANG!);
  if (!stdout.split(/\r?\n/).some((s) => normalize(s) === wanted))
    throw new UnsupportedError(`Linux locale ${nativeVariables(value).LANG} is not installed`);
}
