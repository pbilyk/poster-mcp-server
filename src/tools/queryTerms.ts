/**
 * Query terms for the tool search. The catalog is written in English -- tool names, titles and
 * descriptions all -- while the people using it through an assistant mostly ask in Ukrainian, and
 * the search itself is a plain substring scorer with no idea what a word means. Left alone it
 * scored every Cyrillic query at zero: "історія чека" matched nothing, and the model paid for a
 * dead search before retrying in English.
 *
 * So a Ukrainian token is resolved here, before scoring, against a glossary of domain stems. The
 * model translating the question from context is still the better path (and the search tool's
 * description asks it to); this is the net underneath, for when it searches in the language it
 * was asked in.
 */

/**
 * Ukrainian stem -> English stems to score with. Both sides are stems, not words, because the
 * scorer matches substrings: `істор` catches історія/історії/історію, and `histor` catches
 * history/historical wherever the catalog spells it. The longest matching key wins, so a broad
 * stem can sit next to a narrower one (`зал` -> hall, `залишк` -> leftovers) without swallowing it.
 *
 * Ukrainian only, deliberately. Add a stem when a real query misses, and keep the English side
 * to words that actually appear in the catalog -- a term that matches nothing is dead weight.
 */
const GLOSSARY: Readonly<Record<string, readonly string[]>> = {
  // Orders and their history
  // The catalog says "check" for a receipt as often as "transaction" ("who changed what on one
  // check"), and it is the rarer word of the two, so it carries most of the weight.
  чек: ['check', 'transaction', 'order', 'receipt'],
  замовлен: ['order', 'transaction'],
  транзакц: ['transaction'],
  істор: ['histor'],
  позиці: ['product', 'item'],
  гост: ['guest'],
  офіціант: ['waiter'],
  стіл: ['table'],
  стол: ['table'],
  зал: ['hall'],
  // Menu
  меню: ['menu'],
  товар: ['product'],
  страв: ['dish'],
  напівфабрикат: ['prepack'],
  техкарт: ['tech card', 'ingredient'],
  інгредієнт: ['ingredient'],
  модифікатор: ['modifier', 'modificator'],
  модифікац: ['modifier', 'modification'],
  категор: ['categor'],
  цех: ['workshop'],
  кухн: ['workshop', 'kitchen'],
  штрих: ['barcode'],
  одиниц: ['unit'],
  ваг: ['weight'],
  // Storage
  склад: ['storage'],
  залишк: ['leftover', 'stock'],
  // "Скільки залишилося ...?" -- the verb, not the noun, is how staff usually ask about stock.
  залиш: ['leftover', 'stock'],
  наявніст: ['leftover', 'stock'],
  постач: ['suppl'],
  постав: ['suppl'],
  списан: ['write_off', 'write-off'],
  інвентаризац: ['inventory'],
  переміщен: ['movement'],
  перероб: ['butchery', 'manufacture'],
  // Money
  ціна: ['price'],
  цін: ['price'],
  собівартіст: ['cost'],
  сум: ['sum', 'total'],
  виручк: ['revenue'],
  виторг: ['revenue'], // the colloquial word for the day's take
  прибут: ['profit'],
  витрат: ['expense', 'finance'],
  фінанс: ['finance'],
  рахунок: ['account'],
  рахунк: ['account'],
  оплат: ['payment'],
  готівк: ['cash'],
  карт: ['card'],
  термінал: ['terminal'],
  податок: ['tax'],
  податк: ['tax'],
  фіскал: ['fiscal'],
  чайов: ['tip'],
  каса: ['cash', 'shift'],
  кас: ['cash', 'shift'],
  // `зміна` is a cash shift and `змінити` is an update -- one stem, both readings scored.
  змін: ['shift', 'update'],
  // Customers and loyalty
  клієнт: ['client', 'customer'],
  покупц: ['client', 'customer'],
  груп: ['group'],
  лояльніст: ['loyalty'],
  бонус: ['bonus'],
  знижк: ['discount'],
  акці: ['promotion'],
  промо: ['promotion'],
  // People and access
  співробітник: ['employee'],
  працівник: ['employee'],
  доступ: ['access'],
  налаштуван: ['settings'],
  // Reporting
  продаж: ['sales'],
  звіт: ['report'],
  аналітик: ['analytics'],
  середн: ['average'],
  кількіст: ['count'],
  дата: ['date'],
  день: ['day', 'date'],
  дні: ['day', 'date'],
  тижн: ['week'],
  тиждень: ['week'],
  місяц: ['month'],
  період: ['date', 'range'],
  час: ['time'],
  // Delivery
  доставк: ['delivery'],
  кур: ['courier', 'delivery'],
  онлайн: ['incoming', 'online'],
  // Verbs
  створ: ['create'],
  додат: ['create', 'add'],
  онов: ['update'],
  редагув: ['update'],
  видал: ['delete', 'remove'],
  скасув: ['cancel', 'remove'],
  відновит: ['recover'],
  поверн: ['return', 'recover'],
  отрим: ['get'],
  показ: ['get', 'list'],
  список: ['list'],
  перелік: ['list'],
  знайт: ['search', 'get'],
  пошук: ['search'],
  закрит: ['close'],
  відкрит: ['open'],
};

/** Glossary keys longest-first, so `залишк` is tried before `зал`. */
const STEMS = Object.keys(GLOSSARY).sort((a, b) => b.length - a.length);

const CYRILLIC = /\p{Script=Cyrillic}/u;

export interface ExpandedQuery {
  /**
   * One group of ASCII stems per query word: a Latin word alone, or every English stem its
   * Ukrainian word could mean. Alternatives, not additional terms -- scoring takes the best
   * match within a group, so `чек` (transaction|order|receipt) can't outweigh a word that
   * happens to translate one-to-one.
   */
  groups: string[][];
  /** English stems a Ukrainian word was resolved to, for showing what was actually searched. */
  translated: string[];
  /** Cyrillic words no stem covered -- nothing in the catalog can match them. */
  unresolved: string[];
}

/**
 * Splits a query into scorable terms, resolving Ukrainian words through the glossary. Latin words
 * pass through as typed (the catalog's own language), so an English query behaves exactly as it
 * did before this module existed.
 */
export function expandQuery(query: string): ExpandedQuery {
  const groups: string[][] = [];
  const translated: string[] = [];
  const unresolved: string[] = [];

  const words = query
    .toLowerCase()
    // An apostrophe belongs to the word (кур'єр), so it is not a separator; everything that is
    // neither a letter nor a digit is.
    .replace(/[’ʼ]/g, "'")
    .split(/[^\p{L}\p{N}']+/u)
    .filter((word) => word.length > 0);

  for (const word of words) {
    if (/^[a-z0-9]+$/.test(word)) {
      groups.push([word]);
      continue;
    }
    if (!CYRILLIC.test(word)) continue;

    const stem = STEMS.find((candidate) => word.startsWith(candidate));
    if (!stem) {
      unresolved.push(word);
      continue;
    }
    const meanings = GLOSSARY[stem]!;
    groups.push([...meanings]);
    translated.push(...meanings);
  }

  return {
    groups,
    translated: [...new Set(translated)],
    unresolved: [...new Set(unresolved)],
  };
}
