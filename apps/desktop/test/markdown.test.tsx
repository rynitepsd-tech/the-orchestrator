import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { renderInline } from "../src/components/Markdown";

const html = (text: string) => renderToStaticMarkup(<p>{renderInline(text, "t")}</p>);

describe("inline markdown", () => {
  test("bold and italic may hold code", () => {
    expect(html("**`throttle()`** is gone")).toMatch(
      /<strong><code[^>]*>throttle\(\)<\/code><\/strong> is gone/,
    );
    expect(html("*see `TIME`*")).toMatch(/<em>see <code[^>]*>TIME<\/code><\/em>/);
  });

  test("a file name in code opens the file, bold or not", () => {
    expect(html("**`rate-limit.ts`** is new")).toMatch(
      /<strong><button[^>]*>rate-limit\.ts<\/button><\/strong> is new/,
    );
  });

  test("markers inside code stay literal", () => {
    expect(html("`a ** b ** c`")).toMatch(/<code[^>]*>a \*\* b \*\* c<\/code>/);
  });

  test("multiplication and snake_case are not emphasis", () => {
    expect(html("2 * 3 * 4")).toBe("<p>2 * 3 * 4</p>");
    expect(html("max_retry_count")).toBe("<p>max_retry_count</p>");
  });

  test("html is escaped", () => {
    expect(html("<img src=x onerror=alert(1)>")).not.toContain("<img");
  });

  test("a javascript: link never becomes a link", () => {
    expect(html("[click](javascript:alert(1))")).not.toMatch(/href="javascript/i);
  });
});
