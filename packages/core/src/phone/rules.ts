import raw from './rules.json';

/**
 * The structural rules for a number that cannot be a person's phone: service codes, fictional, premium-rate,
 * toll-free and non-geographic numbers. They live in ONE data file (rules.json), which TypeScript reads
 * here and which is embedded, as generated SQL, in migration 0017 (the table CHECK and the function the
 * write path calls). A test regenerates the SQL from the file and fails when the migration differs, and a
 * property test runs generated numbers through both and compares the verdicts.
 *
 * Deliberately NOT here: which +1 numbers are US, Canadian or Caribbean. There is no hand-kept list of
 * area codes by country: a +1 number outside the US is accepted as a contact, and the country is determined
 * by provider lookup in the verification milestone, where non-US numbers become ineligible for messaging.
 */

export type NanpPart = 'area' | 'exchange';

export interface PhoneRule {
  part: NanpPart;
  /** The rejection reason this rule gives (a member of PHONE_REJECTIONS). */
  reason: string;
  /** Either an anchored regular expression (the same syntax in JavaScript and PostgreSQL) ... */
  pattern?: string;
  /** ... or a list of exact three-digit codes. */
  codes?: readonly string[];
}

interface RawRule {
  reason: string;
  pattern?: string;
  codes?: string[];
}

function toRules(part: NanpPart, list: unknown): PhoneRule[] {
  if (!Array.isArray(list)) throw new Error(`phone rules: ${part} must be a list`);
  return list.map((entry: unknown): PhoneRule => {
    const { reason, pattern, codes } = entry as RawRule;
    if (typeof reason !== 'string' || !/^[a-z_]{3,40}$/.test(reason)) {
      throw new Error('phone rules: every rule needs a reason');
    }
    if ((pattern === undefined) === (codes === undefined)) {
      throw new Error(`phone rules: ${reason} needs exactly one of pattern and codes`);
    }
    if (pattern !== undefined && !/^\^\[[0-9-]+\][0-9A-Za-z[\]-]*\$$/.test(pattern)) {
      throw new Error(`phone rules: ${reason} has a pattern outside the supported subset`);
    }
    if (codes !== undefined && !codes.every((c) => /^[2-9][0-9]{2}$/.test(c))) {
      throw new Error(`phone rules: ${reason} has a code that is not three digits`);
    }
    return {
      part,
      reason,
      ...(pattern === undefined ? {} : { pattern }),
      ...(codes === undefined ? {} : { codes }),
    };
  });
}

const source = raw as { areaCodes: unknown; exchanges: unknown };

/** Area-code rules, then exchange rules, each in file order: the order the verdict reason is decided in. */
export const PHONE_RULES: readonly PhoneRule[] = [
  ...toRules('area', source.areaCodes),
  ...toRules('exchange', source.exchanges),
];

/** The reason of the first rule that rejects a three-digit code in this part of the number, or null. */
export function ruleReason(part: NanpPart, code: string): string | null {
  for (const rule of PHONE_RULES) {
    if (rule.part !== part) continue;
    if (
      rule.pattern !== undefined ? new RegExp(rule.pattern).test(code) : rule.codes?.includes(code)
    ) {
      return rule.reason;
    }
  }
  return null;
}

/** Every reason the rule file can give. */
export const RULE_REASONS: readonly string[] = [...new Set(PHONE_RULES.map((r) => r.reason))];

const sqlList = (codes: readonly string[]): string => codes.map((c) => `'${c}'`).join(', ');

/**
 * The SQL of `contact_phone_rejection(text)`, generated from the rules. Migration 0017 contains this text
 * verbatim between its BEGIN and END markers; the test `phone-rules: the migration embeds the generated SQL`
 * compares them. Returns the reason a stored E.164 number is refused, or NULL when it is acceptable.
 * Decision order: shape, leading 0 or 1 in the area code, leading 0 or 1 in the exchange, the area-code
 * rules, the exchange rules. The TypeScript normaliser decides in the same order.
 */
export function phoneRulesSql(): string {
  const when = (rule: PhoneRule): string => {
    const part = rule.part === 'area' ? 'substr(p_phone, 3, 3)' : 'substr(p_phone, 6, 3)';
    const test =
      rule.pattern !== undefined
        ? `${part} ~ '${rule.pattern}'`
        : `${part} IN (${sqlList(rule.codes ?? [])})`;
    return `    WHEN ${test} THEN '${rule.reason}'`;
  };
  return [
    'CREATE FUNCTION contact_phone_rejection(p_phone text) RETURNS text',
    'LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$',
    '  SELECT CASE',
    "    WHEN p_phone IS NULL OR p_phone !~ '^\\+1[0-9]{10}$' THEN 'invalid_format'",
    "    WHEN substr(p_phone, 3, 1) IN ('0', '1') THEN 'invalid_area_code'",
    "    WHEN substr(p_phone, 6, 1) IN ('0', '1') THEN 'invalid_exchange'",
    ...PHONE_RULES.map(when),
    '    ELSE NULL',
    '  END',
    '$$;',
  ].join('\n');
}
