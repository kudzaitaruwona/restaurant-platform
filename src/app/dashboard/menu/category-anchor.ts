/**
 * The id the jump links point at. Its own module, not `menu-filter`'s: the
 * server screen calls it too, and a server component can't call an export of a
 * 'use client' module (#156).
 */
export const categoryAnchor = (categoryId: string) => `category-${categoryId}`;
