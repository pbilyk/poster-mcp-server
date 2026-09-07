import { describe, expect, it } from 'vitest';
import { expandQuery } from '../src/tools/queryTerms.js';

describe('expandQuery', () => {
  it('passes an English query through as typed, one group per word', () => {
    expect(expandQuery('Stock Leftovers 2024')).toEqual({
      groups: [['stock'], ['leftovers'], ['2024']],
      translated: [],
      unresolved: [],
    });
  });

  it('resolves a Ukrainian word to the English stems the catalog is written in', () => {
    const { groups, translated } = expandQuery('історія чека');

    expect(groups[0]).toEqual(['histor']);
    expect(groups[1]).toContain('transaction');
    expect(translated).toContain('histor');
  });

  it('keeps a word alternatives in one group, so they score as one word not three', () => {
    const [group] = expandQuery('чек').groups;

    expect(group!.length).toBeGreaterThan(1);
    expect(expandQuery('чек').groups).toHaveLength(1);
  });

  it('matches any inflection of a word through its stem', () => {
    for (const word of ['історія', 'історії', 'історію', 'історією']) {
      expect(expandQuery(word).groups).toEqual([['histor']]);
    }
    expect(expandQuery('залишки').groups).toEqual([['leftover', 'stock']]);
    expect(expandQuery('залишків').groups).toEqual([['leftover', 'stock']]);
  });

  it('prefers the longest matching stem, so a narrow word beats a broad prefix', () => {
    // `зал` (hall) is a prefix of `залишк` (leftovers) -- the specific reading has to win.
    expect(expandQuery('зал').groups).toEqual([['hall']]);
    expect(expandQuery('залишки').groups).toEqual([['leftover', 'stock']]);
  });

  it('handles an apostrophe inside a word rather than splitting on it', () => {
    expect(expandQuery("кур'єрська доставка").groups).toEqual([
      ['courier', 'delivery'],
      ['delivery'],
    ]);
    // A typographic apostrophe is the one a phone keyboard produces.
    expect(expandQuery('кур’єр').groups).toEqual([['courier', 'delivery']]);
  });

  it('mixes languages in one query without losing either side', () => {
    const { groups } = expandQuery('історія order 388678');

    expect(groups).toEqual([['histor'], ['order'], ['388678']]);
  });

  it('reports the Ukrainian words no stem covered, and scores nothing for them', () => {
    const { groups, unresolved } = expandQuery('борщ рецепт');

    expect(groups).toEqual([]);
    expect(unresolved).toEqual(['борщ', 'рецепт']);
  });

  it('drops a script it has no glossary for instead of guessing', () => {
    expect(expandQuery('伝票 履歴')).toEqual({ groups: [], translated: [], unresolved: [] });
  });
});
