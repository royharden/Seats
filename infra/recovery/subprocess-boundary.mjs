// Helpers receive no inherited application/PG/API tokens or model session env.
const keys = ['SystemRoot','SYSTEMROOT','WINDIR','PATH','Path','PATHEXT','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','ProgramData'];
export function childEnvironment(source = process.env, secrets = []) {
  const env = {};
  for (const key of keys) if (source[key] !== undefined) {
    const value = String(source[key]);
    for (const secret of secrets) if (value.includes(secret)) throw Error('Private value blocked at subprocess environment boundary.');
    env[key] = value;
  }
  return env;
}
