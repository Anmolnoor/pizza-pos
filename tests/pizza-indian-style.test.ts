/**
 * Indian style and the spice level: Indian style puts ginger, garlic and cilantro on a pizza or a
 * half for one topping's price, each taken off or made extra as a pizza's own ingredients are; the
 * spice level is one note for the whole pizza.
 *
 * Run: npm run test:pizza-indian-style
 */
const { assertOrThrow, assertEqualOrThrow, runCases } = require('./helpers/pizza-print-harness');
const { isDeepStrictEqual } = require('node:util');
const { parseMenuFile } = require('../shared/pizza/menu');
const { RecipeError, recipeKey, validateRecipe } = require('../shared/pizza/recipe');
const { slipChanges, ticketLines } = require('../shared/pizza/ticket');
const { indianStyleNames, toppingCounts } = require('../shared/pizza/toppings');
const { lineRecipe } = require('../frontend/src/lib/pizza/line-recipe');
const { newDeal, dealReducer, dealLine } = require('../frontend/src/lib/pizza/deal-state');
const {
  newSheet,
  sheetLine,
  sheetQuote,
  sheetReducer,
} = require('../frontend/src/lib/pizza/sheet-state');
const sample = require('./fixtures/pizza-sample-menu.json');

const catalog = parseMenuFile(sample);
const json = (value: unknown) => JSON.stringify(value);
const same = (actual: unknown, expected: unknown, message: string) =>
  assertOrThrow(isDeepStrictEqual(actual, expected), `${message} (got ${json(actual)})`);

const whole = (part: object, more: object = {}) => ({
  kind: 'pizza',
  v: 1,
  sizeId: 'large',
  whole: { pizzaId: 'garden', removed: [], ...part },
  ...more,
});
const after = (state: object, ...actions: object[]) =>
  actions.reduce((current, action) => sheetReducer(current, action), state);

function refused(raw: unknown, expected: string, message: string, menu = catalog): void {
  let error: any;
  try {
    validateRecipe(menu, raw);
  } catch (caught) {
    error = caught;
  }
  assertOrThrow(error instanceof RecipeError, `${message}: refused`);
  assertEqualOrThrow(error.message, expected, `${message}: says what to do`);
}

runCases('Indian style and spice level', {
  'Indian style is three ingredients, less any the pizza already has': () => {
    same(indianStyleNames(catalog.pizzas[0]), ['Ginger', 'Garlic', 'Cilantro'], 'on a Garden');
    same(
      indianStyleNames({
        ...catalog.pizzas[0],
        ingredients: ['garlic', 'Cheese'],
      }),
      ['Ginger', 'Cilantro'],
      'a pizza with garlic keeps its own, whatever its case',
    );
  },

  'a recipe with Indian style and a spice level is accepted and normalised': () => {
    const recipe = validateRecipe(
      catalog,
      whole(
        { indian: true, removed: ['Olives', 'Ginger'], extra: ['Cilantro'] },
        { spice: 'extra-hot' },
      ),
    );
    same(
      recipe,
      {
        kind: 'pizza',
        v: 1,
        sizeId: 'large',
        whole: {
          pizzaId: 'garden',
          removed: ['Ginger', 'Olives'],
          extra: ['Cilantro'],
          indian: true,
        },
        spice: 'extra-hot',
      },
      'Indian names sit in removed and extra with the pizza’s own',
    );
    for (const spice of ['mild', 'medium', 'hot', 'extra-hot'])
      assertEqualOrThrow(
        validateRecipe(catalog, whole({}, { spice })).spice,
        spice,
        `${spice} is a spice level`,
      );
    assertEqualOrThrow(
      recipeKey(whole({ indian: true })) === recipeKey(whole({})),
      false,
      'Indian style is part of the key',
    );
  },

  'what Indian style and spice cannot be is refused': () => {
    refused(
      whole({ removed: ['Ginger'] }),
      'Garden does not have that ingredient. Choose what to remove again',
      'Ginger off a pizza that is not Indian style',
    );
    refused(
      whole({ extra: ['Garlic'] }),
      'Garden does not have that ingredient. Choose what to make extra again',
      'extra Garlic on a pizza that is not Indian style',
    );
    refused(
      whole({ indian: 'yes' }),
      'This item could not be read. Remove it and add it again',
      'indian is true or absent',
    );
    refused(
      whole({}, { spice: 'volcanic' }),
      'Choose mild, medium, hot or extra hot',
      'an unknown spice',
    );
    const noToppings = parseMenuFile({ ...sample, toppings: undefined });
    refused(
      whole({ indian: true }),
      'This menu has no price for Indian style. Take Indian style off',
      'Indian style on a menu with no topping price',
      noToppings,
    );
    assertEqualOrThrow(
      validateRecipe(noToppings, whole({}, { spice: 'hot' })).spice,
      'hot',
      'a spice level needs no topping price',
    );
  },

  'a pizza that has garlic, in any case, keeps it its own ingredient under Indian style': () => {
    const garlicky = {
      ...catalog,
      pizzas: [{ ...catalog.pizzas[0], ingredients: [...catalog.pizzas[0].ingredients, 'GARLIC'] }],
    };
    refused(
      whole({ indian: true, removed: ['Garlic'], extra: ['GARLIC'] }),
      'Garden does not have that ingredient. Choose what to remove again',
      'Garlic is not a second ingredient beside the pizza’s GARLIC',
      garlicky,
    );
    assertEqualOrThrow(
      validateRecipe(garlicky, whole({ indian: true, removed: ['GARLIC', 'Ginger'] })).whole.removed
        .length,
      2,
      'the pizza’s GARLIC and Indian Ginger come off',
    );
  },

  'Indian style is charged as one topping, and each Indian extra as another': () => {
    same(
      toppingCounts(whole({ indian: true, removed: ['Ginger'], extra: ['Garlic'] })),
      { whole: 2, half: 0 },
      'whole: Indian style and extra garlic; no ginger is free',
    );
    same(
      toppingCounts({
        kind: 'pizza',
        v: 1,
        sizeId: 'large',
        halves: [
          { pizzaId: 'garden', removed: [], indian: true },
          { pizzaId: 'island', removed: [] },
        ],
      }),
      { whole: 0, half: 1 },
      'Indian style on one half is a half topping',
    );
  },

  'the kitchen ticket and the slip say Indian style first, and the spice on its own line': () => {
    const recipe = whole(
      { indian: true, removed: ['Ginger', 'Olives'], extra: ['Cilantro'] },
      { cook: 'well-done', spice: 'extra-hot' },
    );
    same(
      ticketLines(catalog, validateRecipe(catalog, recipe), 42).detailLines,
      ['INDIAN STYLE', 'NO GINGER, NO OLIVES', 'EXTRA CILANTRO', 'WELL DONE', 'SPICE: EXTRA-HOT'],
      'ticket lines',
    );
    same(
      slipChanges(catalog, validateRecipe(catalog, recipe)),
      [
        { indent: 0, text: '+ INDIAN STYLE', charge: 'whole' },
        { indent: 0, text: 'NO Ginger' },
        { indent: 0, text: 'NO Olives' },
        { indent: 0, text: '+ EXTRA Cilantro', charge: 'whole' },
        { indent: 0, text: 'WELL DONE' },
        { indent: 0, text: 'SPICE: EXTRA-HOT' },
      ],
      'slip lines, Indian style charged',
    );
  },

  'a whole pizza with only Indian style or only a spice level is not a plain pizza': () => {
    assertOrThrow(lineRecipe(whole({ indian: true })) !== null, 'Indian style keeps its recipe');
    assertOrThrow(lineRecipe(whole({}, { spice: 'mild' })) !== null, 'a spice keeps its recipe');
  },

  'on the sheet: Indian style on, its ingredients tapped, then off again': () => {
    const start = newSheet({ pizzaId: 'garden', sizeId: 'large' });
    const names = indianStyleNames(catalog.pizzas[0]);
    const on = after(
      start,
      { type: 'indian', half: 0, on: true, names },
      { type: 'ingredient', half: 0, name: 'Ginger' },
      { type: 'ingredient', half: 0, name: 'Garlic' },
      { type: 'ingredient', half: 0, name: 'Garlic' },
      { type: 'ingredient', half: 0, name: 'Olives' },
      { type: 'spice', spice: 'hot' },
    );
    same(
      sheetLine(catalog, on).recipe,
      whole({ indian: true, removed: ['Ginger', 'Olives'], extra: ['Garlic'] }, { spice: 'hot' }),
      'the line holds Indian style, its changes and the spice',
    );
    same(sheetQuote(catalog, on, undefined, false).counts, { whole: 2, half: 0 }, 'two toppings');

    const off = after(on, { type: 'indian', half: 0, on: false, names });
    same(
      [off.halves[0].indian, off.halves[0].removed, off.halves[0].extra],
      [false, ['Olives'], []],
      'off takes the Indian changes with it and keeps the pizza’s own',
    );
    same(after(off, { type: 'spice', spice: null }).spice, null, 'the spice goes back to none');

    const loaded = after(newSheet(), {
      type: 'load',
      line: {
        product: { id: 'pz-garden' },
        variant: { id: 'pz-garden-large' },
        quantity: 1,
        addons: [],
        special_instructions: '',
        recipe: sheetLine(catalog, on).recipe,
      },
    });
    same(
      [loaded.halves[0].indian, loaded.spice],
      [true, 'hot'],
      'a line opened again has Indian style and its spice',
    );
  },

  'a deal pizza takes Indian style and a spice level, and says so on its tab': () => {
    const pizza = (action: object) => ({ type: 'pizza', index: 0, action });
    const state = [
      pizza({ type: 'pizza', half: 0, pizzaId: 'garden' }),
      pizza({
        type: 'indian',
        half: 0,
        on: true,
        names: ['Ginger', 'Garlic', 'Cilantro'],
      }),
      pizza({ type: 'ingredient', half: 0, name: 'Cilantro' }),
      pizza({ type: 'spice', spice: 'medium' }),
    ].reduce(
      (current, action) => dealReducer(current, action),
      newDeal(catalog.deals.find((deal: { id: string }) => deal.id === 'large-combo')),
    );
    const line = dealLine(catalog, state);
    same(
      line.tabs[0].summary,
      'Garden · INDIAN STYLE · NO CILANTRO · SPICE: MEDIUM',
      'the tab summary',
    );
    same(
      line.tabs[0].lines,
      ['1) LARGE GARDEN', '   INDIAN STYLE', '   NO CILANTRO', '   SPICE: MEDIUM'],
      'the tab’s ticket lines',
    );
  },
});
