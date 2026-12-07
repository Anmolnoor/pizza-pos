/** What a recipe's extras and added toppings are charged as: FloCafe add-ons a menu load makes. */
import type { CatalogPizza, OrderLineRecipe, PizzaPart } from './types';

/** One topping on a whole pizza, at the menu's topping price. */
export const TOPPING_ADDON = 'ad-topping';
/** One topping on one half of a half and half, at half that price. */
export const HALF_TOPPING_ADDON = 'ad-topping-half';
/** The most toppings added to one pizza or one half. */
export const MAX_ADDED_TOPPINGS = 10;
/** What Indian style puts on a pizza or a half, charged as one topping. */
export const INDIAN_STYLE = ['Ginger', 'Garlic', 'Cilantro'] as const;

/** The Indian style ingredients a pizza does not already have, whatever their case. */
export function indianStyleNames(pizza: CatalogPizza): string[] {
  const has = new Set(pizza.ingredients.map((name) => name.toLowerCase()));
  return INDIAN_STYLE.filter((name) => !has.has(name.toLowerCase()));
}

/** What one pizza or half has: the pizza's ingredients and, when it is Indian style, what that adds. */
export const partIngredients = (pizza: CatalogPizza, part: { indian?: unknown }): string[] =>
  part.indian === true ? [...pizza.ingredients, ...indianStyleNames(pizza)] : pizza.ingredients;

export const isToppingAddon = (id: unknown): boolean =>
  id === TOPPING_ADDON || id === HALF_TOPPING_ADDON;

/**
 * A line's add-ons as the kitchen is shown them, on a ticket or a display: without the two
 * topping add-ons. Those are the charge, and the recipe lines already name each topping, so
 * "+ Topping x2" under them would read as two more to put on. A list stored as JSON text is
 * read first; anything that is not a list is handed back as it came.
 */
export function kitchenAddons<T>(addons: T): T {
  let list: unknown = addons;
  if (typeof addons === 'string') {
    try {
      list = JSON.parse(addons);
    } catch {
      return addons;
    }
  }
  if (!Array.isArray(list)) return addons;
  return list.filter((addon) => !isToppingAddon(addon?.id)) as T;
}

/**
 * How many of each topping add-on one of a line carries: Indian style, every extra and every
 * added topping of a whole pizza counts as a whole topping, and every one on a half as a half
 * topping. A deal adds up its pizzas. A recipe that is not one, or is malformed, counts for nothing.
 */
export function toppingCounts(recipe: OrderLineRecipe | null | undefined): {
  whole: number;
  half: number;
} {
  const counts = { whole: 0, half: 0 };
  const pizzas = recipe?.kind === 'deal' ? recipe.pizzas : recipe?.kind === 'pizza' ? [recipe] : [];
  for (const pizza of Array.isArray(pizzas) ? pizzas : []) {
    const size = (list: unknown) => (Array.isArray(list) ? list.length : 0);
    const charged = (part: PizzaPart | undefined) =>
      size(part?.extra) + size(part?.added) + (part?.indian === true ? 1 : 0);
    counts.whole += charged(pizza?.whole);
    for (const half of Array.isArray(pizza?.halves) ? pizza.halves : [])
      counts.half += charged(half);
  }
  return counts;
}
