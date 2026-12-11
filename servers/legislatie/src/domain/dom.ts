import type { ChildNode, Element } from "domhandler";
import { isTag, isText } from "domhandler";

/** Small helpers over the parsed page (htmlparser2's DOM). Nothing here knows what a division or an article is. */

/** Whitespace of every kind (non-breaking spaces and the byte-order mark included) collapsed to single spaces, ends trimmed. */
export const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The classes of an element, in order. */
export const classesOf = (element: Element): readonly string[] => {
  const raw = element.attribs["class"];
  if (raw === undefined || raw === "") return [];
  return /\s/.test(raw) ? raw.trim().split(/\s+/) : [raw];
};

export const hasClass = (element: Element, name: string): boolean => classesOf(element).includes(name);

export const elementChildren = (element: Element): readonly Element[] => element.children.filter(isTag);

/** The first child element that has the class. */
export const childWithClass = (element: Element, name: string): Element | undefined => element.children.find((child): child is Element => isTag(child) && hasClass(child, name));

/** Every text under the node (comments excluded), in document order, collapsed. The portal's "..." placeholders and "+" toggles are not text of the act. */
export const textOf = (node: ChildNode): string => collapse(rawText(node));

const rawText = (node: ChildNode): string => {
  if (isText(node)) return node.data;
  if (!isTag(node)) return "";
  if (isPlaceholder(node)) return "";
  return node.children.map(rawText).join("");
};

/** The portal's collapse toggles ("+") and short forms ("...") that stand in for text shown elsewhere. */
export const isPlaceholder = (element: Element): boolean =>
  classesOf(element).some((name) => name === "TAG_COLLAPSED" || name.endsWith("_SHORT"));

/** The text at the start of the element, at least `length` characters when it has that many, without reading all of it. */
export const leadingText = (node: ChildNode, length: number): string => {
  let out = "";
  const visit = (current: ChildNode): void => {
    if (out.length >= length) return;
    if (isText(current)) {
      out += current.data;
      return;
    }
    if (!isTag(current) || isPlaceholder(current)) return;
    for (const child of current.children) visit(child);
  };
  visit(node);
  return out;
};

/** The first element in the tree (depth first, document order) that passes the test. */
export const findElement = (nodes: readonly ChildNode[], test: (element: Element) => boolean): Element | undefined => {
  for (const node of nodes) {
    if (!isTag(node)) continue;
    if (test(node)) return node;
    const inner = findElement(node.children, test);
    if (inner !== undefined) return inner;
  }
  return undefined;
};

/** Every element in the tree (depth first, document order) that passes the test. */
export const findElements = (nodes: readonly ChildNode[], test: (element: Element) => boolean): readonly Element[] => {
  const found: Element[] = [];
  const visit = (list: readonly ChildNode[]): void => {
    for (const node of list) {
      if (!isTag(node)) continue;
      if (test(node)) found.push(node);
      visit(node.children);
    }
  };
  visit(nodes);
  return found;
};
