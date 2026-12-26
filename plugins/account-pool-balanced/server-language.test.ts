import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { exitNames, knownAccountError } from "./account-labels";
import { copy } from "./copy";
import { serverText } from "./server-text";

const CYRILLIC = /\p{Script=Cyrillic}/u;
/** Some texts hold both languages: «Russian / English». */
const RUSSIAN_HALF = /[^/]*\p{Script=Cyrillic}[^/]* \/ (?=[A-Za-z])/gu;
/** Stands for a value that is known only at run time. */
const VALUE = "7";

/** Every text an expression can give, or null where it is not a text. Parts that are no texts go to `rest`. */
function texts(node: ts.Expression, rest: ts.Node[]): string[] | null {
  const orValue = (part: ts.Expression): string[] => {
    const found = texts(part, rest);
    if (!found) rest.push(part);
    return found ?? [VALUE];
  };
  const join = (left: string[], right: string[]) => left.flatMap(a => right.map(b => a + b));
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node)) return texts(node.expression, rest);
  if (ts.isTemplateExpression(node)) return node.templateSpans.reduce(
    (all, span) => join(join(all, orValue(span.expression)), [span.literal.text]), [node.head.text]);
  const choice = (parts: ts.Expression[], other: ts.Node[]) => {
    const inner: ts.Node[] = [], found = parts.map(part => texts(part, inner));
    if (found.every(part => part === null)) return null;
    rest.push(...other, ...inner, ...parts.filter((_, index) => found[index] === null));
    return found.flatMap(part => part ?? [VALUE]);
  };
  if (ts.isConditionalExpression(node)) return choice([node.whenTrue, node.whenFalse], [node.condition]);
  if (!ts.isBinaryExpression(node)) return null;
  const operator = node.operatorToken.kind;
  if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) return choice([node.left, node.right], []);
  if (operator !== ts.SyntaxKind.PlusToken) return null;
  const inner: ts.Node[] = [], left = texts(node.left, inner), right = texts(node.right, inner);
  if (!left && !right) return null;
  rest.push(...inner, ...left ? [] : [node.left], ...right ? [] : [node.right]);
  return join(left ?? [VALUE], right ?? [VALUE]);
}

/** The English text stands next to the Russian one: `[russian, english]` or `{ru, en}`. */
function paired(node: ts.Node): boolean {
  const list = node.parent;
  if (ts.isArrayLiteralExpression(list)) {
    const next = list.elements[list.elements.indexOf(node as ts.Expression) + 1];
    const english = next && texts(next, []);
    return !!english && english.every(text => /[A-Za-z]/.test(text) && !CYRILLIC.test(text));
  }
  for (let at = node; at.parent; at = at.parent) if (ts.isPropertyAssignment(at) && at.name.getText() === "ru")
    return ts.isObjectLiteralExpression(at.parent) && at.parent.properties.some(property => property.name?.getText() === "en");
  return false;
}

/** What the English page makes of a server text. */
function english(text: string): string {
  const own = [copy.ru.common.googleAccount, ...copy.ru.common.weekdaysShort].indexOf(text);
  // The page gives an account without a name and the days of a schedule its own words.
  if (own >= 0) return [copy.en.common.googleAccount, ...copy.en.common.weekdaysShort][own]!;
  return knownAccountError(text, copy.en)
    ?? serverText(copy.en, exitNames([{ id: "proxy-1", version: 1, label: text }], {}, copy.en).get("proxy-1:1")!).replace(RUSSIAN_HALF, "");
}

/** The Russian texts of a source file that a person with an English page would see as they are. */
function withoutEnglish(name: string, source: string): { russian: number; left: string[] } {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const left: string[] = [];
  let russian = 0;
  const visit = (node: ts.Node): void => {
    const rest: ts.Node[] = [], found = ts.isExpression(node) ? texts(node, rest) : null;
    if (!found) { ts.forEachChild(node, visit); return; }
    const own = found.filter(text => CYRILLIC.test(text));
    russian += own.length;
    if (!paired(node)) for (const text of own) if (CYRILLIC.test(english(text)))
      left.push(`${name}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${text}`);
    rest.forEach(visit);
  };
  visit(file);
  return { russian, left };
}

describe("Russian texts of the server", () => {
  it("all have an English text: in `server` of copy.ts, or next to them", () => {
    const root = join(import.meta.dirname, "src");
    const files = (readdirSync(root, { recursive: true }) as string[]).filter(name => /\.tsx?$/.test(name) && !/\.test\.|-fixture\.ts$/.test(name));
    const checked = files.map(name => withoutEnglish(name, readFileSync(join(root, name), "utf8")));
    // The texts are really found, otherwise the check below would pass on nothing.
    expect(checked.reduce((sum, { russian }) => sum + russian, 0)).toBeGreaterThan(80);
    expect(checked.flatMap(({ left }) => left)).toEqual([]);
  });

  it.each([
    ["a refusal", "throw Error('Новый отказ')", "Новый отказ"],
    ["a text with a value", "const text = `Осталось ${count} мест`", "Осталось 7 мест"],
    ["one branch of a choice", "fail(busy ? 'Аккаунт Claude не найден.' : 'Новый отказ')", "Новый отказ"],
    ["a text in parts", "fail('Новый ' + 'отказ ' + code)", "Новый отказ 7"],
    ["a text inside a value", "fail(`${rows.map(row => row.ok ? 'да' : row.name).join()} ok`)", "да"],
    ["a second text after a pair", "fail('Отказ / Refused. ' + 'Повторите позже.')", "Refused. Повторите позже."],
    ["a list without English", "const words = ['один', 'два']", "один"],
  ])("finds %s", (_, source, text) => {
    const { left } = withoutEnglish("a.ts", source);
    expect(left.length).toBeGreaterThan(0);
    expect(left.some(line => line.startsWith("a.ts:1 ") && line.endsWith(text))).toBe(true);
  });

  it.each([
    ["a text of the dictionary", "fail(`Не удалось обновить квоты: HTTP ${status}.`)"],
    ["both languages in one text", "fail(`Отказ ${code} / Refused ${code}. ` + 'Повторите / Retry.')"],
    ["a pair", "const [ru, en] = model ? [`модель ${model}`, `model ${model}`] : ['эту модель', 'this model']"],
    ["named languages", "const text = { ru: `Предел ${a ? 'есть' : 'нет'}`, en: 'Limit' }"],
    ["a comment", "// Новый отказ\nfail('Refused')"],
  ])("accepts %s", (_, source) => {
    expect(withoutEnglish("a.ts", source).left).toEqual([]);
  });
});
