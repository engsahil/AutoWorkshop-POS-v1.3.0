import { describe, it, expect, beforeEach } from 'vitest';
import { resetWorkspace } from '../../test/workspace';
import { getSettings, mergeAppSettings, saveSettings, withTx } from '../db';
import { DEFAULT_SETTINGS } from '../db';
import type { AppSettings, MetaRecord } from '../types';

beforeEach(async () => {
  await resetWorkspace();
});

describe('settings persistence', () => {
  it('defaults the winter snowman to off and keeps it off after a reload', async () => {
    const initial = await getSettings();
    expect(initial.winter?.enabled).toBe(false);

    await saveSettings({ ...initial, winter: { enabled: false } });
    expect((await getSettings()).winter?.enabled).toBe(false);
  });

  it('persists the snowman toggle together with the rest of the settings', async () => {
    const initial = await getSettings();
    const next: AppSettings = {
      ...initial,
      winter: { enabled: true },
      profile: { ...initial.profile, name: 'Winter Motors' }
    };
    await saveSettings(next);

    const stored = await getSettings();
    expect(stored.winter?.enabled).toBe(true);
    expect(stored.profile.name).toBe('Winter Motors');
    // Unrelated settings survive the write.
    expect(stored.documents.paymentMethods).toEqual(initial.documents.paymentMethods);
    expect(stored.security.sessionHours).toBe(initial.security.sessionHours);
  });

  it('merges defaults into a settings record written before the winter field existed', async () => {
    const legacy = { ...DEFAULT_SETTINGS } as Partial<AppSettings>;
    delete legacy.winter;
    await withTx(['settings'], 'readwrite', (tx) =>
      tx.put('settings', { key: 'app', value: legacy } satisfies { key: string; value: unknown }));

    const stored = await getSettings();
    expect(stored.winter).toEqual({ enabled: false });
    expect(stored.profile.name).toBe(DEFAULT_SETTINGS.profile.name);
  });

  it('normalizes malformed imported settings sections and rejects non-image artwork data', () => {
    const imported = mergeAppSettings({
      profile: [] as unknown as AppSettings['profile'],
      security: 'not-settings' as unknown as AppSettings['security'],
      attachments: { loginArt: 'data:text/html;base64,PHNjcmlwdD4=' } as unknown as AppSettings['attachments']
    });

    expect(imported.profile).toEqual(DEFAULT_SETTINGS.profile);
    expect(imported.security).toEqual(DEFAULT_SETTINGS.security);
    expect(imported.attachments.loginArt).toBeNull();
  });

  it('keeps unknown forward fields instead of dropping them silently', async () => {
    const initial = await getSettings();
    const withExtra = { ...initial, futureFlag: true } as AppSettings & { futureFlag?: boolean };
    await saveSettings(withExtra);
    const raw = await withTx(['settings'], 'readonly', (tx) =>
      tx.get<MetaRecord & { value: AppSettings & { futureFlag?: boolean } }>('settings', 'app'));
    expect(raw?.value.futureFlag).toBe(true);
  });
});
