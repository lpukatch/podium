import { NextResponse } from 'next/server';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { RANKING_SETTING_KEYS } from '@/lib/ranking-setting-keys';
import { rankingPreview, rankingPreviewRules } from '@/lib/server/ranking-preview';
import { validateSettings } from '@/lib/settings';

export async function POST(request: Request) {
  try {
    const read = await readJson<Record<string, unknown>>(request);
    if (!read.ok) return NextResponse.json({ error: read.message }, { status: read.status });
    const patch = Object.fromEntries(
      RANKING_SETTING_KEYS.filter((key) => Object.hasOwn(read.value, key)).map((key) => [
        key,
        read.value[key],
      ]),
    );
    const { values, errors } = validateSettings(patch);
    if (errors.length) {
      return NextResponse.json(
        { error: errors.map(({ message }) => message).join(' ') },
        { status: 400 },
      );
    }
    const rules = rankingPreviewRules();
    return rankingPreview(rules, rules, { settingsPatch: values });
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  }
}
