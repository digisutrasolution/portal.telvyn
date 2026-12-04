import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { collectA11yViolations, expectAccessible } from "./a11y";

const rules = (ui: React.ReactElement) => collectA11yViolations(render(ui).container).map((v) => v.rule);

describe("a11y checker", () => {
  it("passes a well-formed fragment", () => {
    const { container } = render(
      <div>
        <h1>Title</h1>
        <h2>Section</h2>
        <label htmlFor="f">Name</label>
        <input id="f" aria-invalid="true" aria-describedby="f-err" />
        <p id="f-err">Required</p>
        <button type="button">Save</button>
        <button type="button" aria-label="Close" />
        <img src="x.png" alt="" />
        <table>
          <caption>Rows</caption>
          <thead><tr><th scope="col">A</th></tr></thead>
          <tbody><tr><td>1</td></tr></tbody>
        </table>
        <div role="tablist" aria-label="T">
          <button role="tab" id="t1" aria-selected="true" aria-controls="p1">One</button>
          <button role="tab" id="t2" aria-selected="false">Two</button>
        </div>
        <div role="tabpanel" id="p1" aria-labelledby="t1">Panel</div>
      </div>,
    );
    expect(() => expectAccessible(container)).not.toThrow();
  });

  it("flags an unnamed control", () => {
    expect(rules(<button type="button" />)).toContain("control-name");
    expect(rules(<input type="text" />)).toContain("control-name");
  });

  it("flags a missing alt, a duplicate id and a dangling reference", () => {
    expect(rules(<img src="x.png" />)).toContain("image-alt");
    expect(rules(<div><span id="a" /><span id="a" /></div>)).toContain("duplicate-id");
    expect(rules(<button type="button" aria-describedby="nope">X</button>)).toContain("idref");
    expect(rules(<label htmlFor="ghost">X</label>)).toContain("idref");
  });

  it("flags tables without caption or headers", () => {
    expect(rules(<table><tbody><tr><td>1</td></tr></tbody></table>).filter((r) => r === "table-structure")).toHaveLength(2);
  });

  it("flags skipped heading levels, positive tabindex and undescribed invalid fields", () => {
    expect(rules(<div><h1>A</h1><h3>B</h3></div>)).toContain("heading-order");
    expect(rules(<button type="button" tabIndex={2}>X</button>)).toContain("tabindex");
    expect(rules(<input aria-label="X" aria-invalid="true" />)).toContain("field-error");
  });

  it("flags a tablist whose selected tab has no labelled panel", () => {
    expect(
      rules(
        <div role="tablist" aria-label="T">
          <button role="tab" aria-selected="true">One</button>
        </div>,
      ),
    ).toContain("tabs");
  });
});
