import { getClient, query } from './db';
import {
  decryptSecret,
  encryptSecret,
  getEffectiveAiConfig,
  getEffectiveSmtpConfig,
  getPublicSettings,
  SETTING_KEYS,
  SettingsValidationError,
  updateAdminSettings
} from './settings';

jest.mock('./db', () => ({
  query: jest.fn(),
  getClient: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;
const mockGetClient = getClient as jest.MockedFunction<typeof getClient>;

describe('settings encryption and persistence', () => {
  const store = new Map<string, { value: string; is_secret: boolean }>();

  beforeEach(() => {
    store.clear();
    mockQuery.mockReset();
    mockGetClient.mockReset();

    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM system_settings')) {
        return {
          rows: Array.from(store.entries()).map(([key, item]) => ({ key, value: item.value }))
        } as any;
      }
      return { rows: [] } as any;
    });

    mockGetClient.mockImplementation(async () => ({
      query: async (sql: string, params?: any[]) => {
        const text = sql.replace(/\s+/g, ' ').trim();
        if (text.startsWith('DELETE FROM system_settings')) {
          store.delete(String(params?.[0]));
        } else if (text.startsWith('INSERT INTO system_settings')) {
          store.set(String(params?.[0]), {
            value: String(params?.[1]),
            is_secret: Boolean(params?.[2])
          });
        }
        return { rows: [] };
      },
      release: jest.fn()
    }) as any);
  });

  test('encryptSecret and decryptSecret round-trip with AES-256-GCM and never store plaintext', () => {
    const env = { SETTINGS_ENCRYPTION_KEY: 'test-encryption-key-123456' } as NodeJS.ProcessEnv;
    const secret = 's3cr3t-smtp-password!';
    const encrypted = encryptSecret(secret, env);
    expect(encrypted.startsWith('enc:v1:')).toBe(true);
    expect(encrypted).not.toContain(secret);
    expect(decryptSecret(encrypted, env)).toBe(secret);
  });

  test('falls back to SMTP_* env vars when DB settings are absent', async () => {
    const env = {
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: '465',
      SMTP_SECURE: 'true',
      SMTP_USER: 'bot@example.com',
      SMTP_PASS: 'env-secret',
      SMTP_FROM: 'GTeam <bot@example.com>'
    } as NodeJS.ProcessEnv;

    const pub = await getPublicSettings(env);
    expect(pub.smtp).toEqual({
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      user: 'bot@example.com',
      from: 'GTeam <bot@example.com>',
      hasPassword: true,
      source: 'env'
    });
    expect((pub.smtp as any).pass).toBeUndefined();

    const eff = await getEffectiveSmtpConfig(env);
    expect(eff?.pass).toBe('env-secret');
    expect(eff?.source).toBe('env');
  });

  test('PUT keeps existing encrypted password when pass is omitted or empty, and clears when clearPassword is true', async () => {
    const env = { SETTINGS_ENCRYPTION_KEY: 'another-key-abcdef' } as NodeJS.ProcessEnv;

    const saved = await updateAdminSettings(
      {
        smtp: {
          host: 'mail.gteam.local',
          port: 587,
          secure: false,
          user: 'noreply@gteam.local',
          pass: 'initial-pass',
          from: 'GTeam <noreply@gteam.local>'
        },
        general: {
          publicBaseUrl: 'https://gteam.example.com/',
          allowPublicRegistration: false,
          resetCodeTtlMinutes: 15
        }
      },
      '11111111-1111-4111-8111-111111111111',
      env
    );

    expect(saved.smtp.source).toBe('db');
    expect(saved.smtp.hasPassword).toBe(true);
    expect(saved.general).toEqual({
      publicBaseUrl: 'https://gteam.example.com',
      allowPublicRegistration: false,
      resetCodeTtlMinutes: 15
    });
    expect(store.get(SETTING_KEYS.smtpPass)?.value).toMatch(/^enc:v1:/);
    expect(store.get(SETTING_KEYS.smtpPass)?.value).not.toContain('initial-pass');

    // 留空 pass 保留原密码
    await updateAdminSettings({ smtp: { host: 'mail2.gteam.local', pass: '' } }, null, env);
    const effAfterKeep = await getEffectiveSmtpConfig(env);
    expect(effAfterKeep?.host).toBe('mail2.gteam.local');
    expect(effAfterKeep?.pass).toBe('initial-pass');

    // clearPassword 显式清除
    const cleared = await updateAdminSettings({ smtp: { clearPassword: true } }, null, env);
    expect(cleared.smtp.hasPassword).toBe(false);
    const effAfterClear = await getEffectiveSmtpConfig(env);
    expect(effAfterClear?.pass).toBe('');
  });

  test('validates port, resetCodeTtlMinutes bounds, and publicBaseUrl protocol', async () => {
    await expect(updateAdminSettings({ smtp: { port: 70000 } }, null)).rejects.toThrow(
      SettingsValidationError
    );
    await expect(
      updateAdminSettings({ general: { resetCodeTtlMinutes: 2 } }, null)
    ).rejects.toThrow(SettingsValidationError);
    await expect(
      updateAdminSettings({ general: { resetCodeTtlMinutes: 60 } }, null)
    ).rejects.toThrow(SettingsValidationError);
    await expect(
      updateAdminSettings({ general: { publicBaseUrl: 'javascript:alert(1)' } }, null)
    ).rejects.toThrow(SettingsValidationError);
  });

  test('AI settings encrypt api key, preserve blank key, clear key, and read effective config', async () => {
    const env = { SETTINGS_ENCRYPTION_KEY: 'ai-test-key-123456' } as NodeJS.ProcessEnv;

    const saved = await updateAdminSettings(
      {
        ai: {
          baseUrl: 'https://api.example.com/v1/',
          model: 'gpt-test',
          apiKey: 'sk-ai-secret',
          maxTokens: 4096
        }
      },
      null,
      env
    );

    expect(saved.ai).toEqual({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-test',
      hasApiKey: true,
      maxTokens: 4096,
      source: 'db'
    });
    expect((saved.ai as any).apiKey).toBeUndefined();
    expect(store.get(SETTING_KEYS.aiApiKey)?.value).toMatch(/^enc:v1:/);
    expect(store.get(SETTING_KEYS.aiApiKey)?.value).not.toContain('sk-ai-secret');
    expect(store.get(SETTING_KEYS.aiApiKey)?.is_secret).toBe(true);

    const eff = await getEffectiveAiConfig(env);
    expect(eff).toEqual({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-test',
      apiKey: 'sk-ai-secret',
      maxTokens: 4096,
      source: 'db'
    });

    // 留空 apiKey 保留原有加密密钥
    await updateAdminSettings({ ai: { model: 'gpt-test-2', apiKey: '' } }, null, env);
    const effAfterKeep = await getEffectiveAiConfig(env);
    expect(effAfterKeep?.model).toBe('gpt-test-2');
    expect(effAfterKeep?.apiKey).toBe('sk-ai-secret');

    // clearApiKey 显式清除
    const cleared = await updateAdminSettings({ ai: { clearApiKey: true } }, null, env);
    expect(cleared.ai.hasApiKey).toBe(false);
    expect(store.has(SETTING_KEYS.aiApiKey)).toBe(false);
    const effAfterClear = await getEffectiveAiConfig(env);
    expect(effAfterClear?.apiKey).toBe('');
    expect(effAfterClear?.baseUrl).toBe('https://api.example.com/v1');
  });

  test('AI settings fall back to env vars, clamp maxTokens, and report none when unconfigured', async () => {
    const emptyEnv = {} as NodeJS.ProcessEnv;
    const pubNone = await getPublicSettings(emptyEnv);
    expect(pubNone.ai).toEqual({
      baseUrl: '',
      model: '',
      hasApiKey: false,
      maxTokens: 2048,
      source: 'none'
    });
    expect(await getEffectiveAiConfig(emptyEnv)).toBeNull();

    const env = {
      AI_BASE_URL: 'http://localhost:11434/v1/',
      AI_MODEL: 'qwen-test',
      AI_API_KEY: 'env-ai-key',
      AI_MAX_TOKENS: '99999'
    } as NodeJS.ProcessEnv;
    const pub = await getPublicSettings(env);
    expect(pub.ai).toEqual({
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen-test',
      hasApiKey: true,
      maxTokens: 16384,
      source: 'env'
    });
    expect(await getEffectiveAiConfig(env)).toEqual({
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen-test',
      apiKey: 'env-ai-key',
      maxTokens: 16384,
      source: 'env'
    });

    const envLow = { ...env, AI_MAX_TOKENS: '10' } as NodeJS.ProcessEnv;
    expect((await getEffectiveAiConfig(envLow))?.maxTokens).toBe(128);
    const envDefault = { AI_BASE_URL: env.AI_BASE_URL, AI_MODEL: env.AI_MODEL } as NodeJS.ProcessEnv;
    expect((await getEffectiveAiConfig(envDefault))?.maxTokens).toBe(2048);
    expect((await getEffectiveAiConfig(envDefault))?.apiKey).toBe('');
  });

  test('rejects non-http AI baseUrl and non-numeric maxTokens', async () => {
    await expect(
      updateAdminSettings({ ai: { baseUrl: 'javascript:alert(1)' } }, null)
    ).rejects.toThrow(SettingsValidationError);
    await expect(
      updateAdminSettings({ ai: { baseUrl: 'file:///etc/passwd' } }, null)
    ).rejects.toThrow(SettingsValidationError);
    await expect(
      updateAdminSettings({ ai: { baseUrl: 'ftp://example.com/v1' } }, null)
    ).rejects.toThrow(SettingsValidationError);
    await expect(
      updateAdminSettings({ ai: { baseUrl: 'https://example.com/v1', maxTokens: 'abc' as any } }, null)
    ).rejects.toThrow(SettingsValidationError);
  });
});
