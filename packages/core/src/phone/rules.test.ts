import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PHONE_REJECTIONS, e164Rejection, isE164, normalizePhone } from './index';
import { PHONE_RULES, RULE_REASONS, phoneRulesSql } from './rules';

const migration = readFileSync(
  new URL('../../../../db/migrations/0015_contacts.sql', import.meta.url),
  'utf8',
);

describe('phone-rules', () => {
  it('phone-rules: the migration embeds the generated SQL', () => {
    const begin = migration.indexOf('-- BEGIN GENERATED phone-rules\n');
    const end = migration.indexOf('\n-- END GENERATED phone-rules');
    expect(begin, 'BEGIN marker').toBeGreaterThan(-1);
    expect(end, 'END marker').toBeGreaterThan(begin);
    const embedded = migration.slice(begin + '-- BEGIN GENERATED phone-rules\n'.length, end);
    // The failure shows the text rules.json generates: paste it between the markers.
    expect(embedded).toBe(phoneRulesSql());
  });

  it('phone-rules: every rejection has a reason in the list and the file covers the policy', () => {
    for (const reason of RULE_REASONS) expect(PHONE_REJECTIONS).toContain(reason);
    const area = (reason: string) =>
      PHONE_RULES.filter((r) => r.part === 'area' && r.reason === reason).flatMap(
        (r) => r.codes ?? [],
      );
    expect(area('toll_free')).toEqual(['800', '833', '844', '855', '866', '877', '888']);
    expect(area('premium_rate')).toEqual(['900', '976']);
    expect(area('fictional_area_code')).toEqual(['555']);
    expect(area('non_geographic')).toEqual([
      '500',
      '521',
      '522',
      '523',
      '524',
      '525',
      '526',
      '527',
      '528',
      '529',
      '533',
      '544',
      '566',
      '577',
      '588',
      '700',
      '710',
    ]);
  });

  it('phone-rules: every N11 area code and exchange is refused with its own reason', () => {
    for (let d = 2; d <= 9; d += 1) {
      expect(e164Rejection(`+1${d}11${d}231234`)).toBe('service_area_code');
      expect(e164Rejection(`+1415${d}111234`)).toBe('service_exchange');
    }
  });

  it('phone-rules: a stored number the rules refuse is never isE164 and never normalised', () => {
    for (const area of ['555', '900', '800', '710', '911']) {
      const e164 = `+1${area}2123456`;
      expect(isE164(e164)).toBe(false);
      expect(normalizePhone(e164)).toMatchObject({ ok: false });
    }
    expect(isE164('+14155550123')).toBe(true);
  });
});
