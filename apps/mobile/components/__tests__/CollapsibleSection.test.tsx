import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Text } from "react-native";
import { CollapsibleSection } from "../CollapsibleSection";

describe("CollapsibleSection", () => {
  let tree: ReactTestRenderer;
  afterEach(() => { if (tree) act(() => tree.unmount()); });

  function render(node: React.ReactElement) {
    act(() => { tree = renderer.create(node); });
    return tree.root.findAllByType(Text).map((n) => String(n.props.children)).join("\n");
  }

  it("builds no body at all while collapsed, and shows the summary in its place", () => {
    const body = jest.fn(() => <Text>the whole ledger</Text>);
    const text = render(
      <CollapsibleSection id="ledger" title="Cleanup ledger" summary="3 receipts; all proved"
        expanded={false} onToggle={() => {}}>{body}</CollapsibleSection>,
    );
    // The point of the render function: a section holding hundreds of lines
    // must not construct them to stay shut.
    expect(body).not.toHaveBeenCalled();
    expect(text).not.toContain("the whole ledger");
    expect(text).toContain("Cleanup ledger");
    expect(text).toContain("3 receipts; all proved");
    expect(tree.root.findAllByProps({ testID: "diag-section-body/ledger" })).toEqual([]);
  });

  it("renders the body once expanded and leaves its text selectable", () => {
    const text = render(
      <CollapsibleSection id="ledger" title="Cleanup ledger" summary="3 receipts"
        expanded onToggle={() => {}}>
        {() => <Text selectable>serial 7 · qualcomm_npu</Text>}
      </CollapsibleSection>,
    );
    expect(text).toContain("serial 7 · qualcomm_npu");
    // Selectable, unbounded: a truncated identifier is the thing this screen
    // exists to avoid, and wrapping a body must not introduce one.
    const selectable = tree.root.findAllByType(Text).filter((n) => n.props.selectable);
    expect(selectable.length).toBe(1);
    expect(selectable[0].props.numberOfLines).toBeUndefined();
    // Expanded, the summary steps aside for the body it was standing in for.
    expect(text).not.toContain("3 receipts");
  });

  it("keeps an attention summary visible whether open or closed", () => {
    const section = (expanded: boolean) => (
      <CollapsibleSection id="backends" title="Backends" attention
        summary="3 backends — error (qualcomm_npu): context load failed"
        expanded={expanded} onToggle={() => {}}>
        <Text>detail</Text>
      </CollapsibleSection>
    );
    expect(render(section(false))).toContain("error (qualcomm_npu): context load failed");
    expect(render(section(true))).toContain("error (qualcomm_npu): context load failed");
  });

  it("reports its own id on press and does nothing else", () => {
    const onToggle = jest.fn();
    render(
      <CollapsibleSection id="startup" title="Startup" summary="total to ready: 900 ms"
        expanded={false} onToggle={onToggle}><Text>detail</Text></CollapsibleSection>,
    );
    const header = tree.root.findAllByProps({ testID: "diag-section-toggle/startup" })
      .find((n) => typeof n.props.onPress === "function")!;
    act(() => header.props.onPress());
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith("startup");
    expect(header.props.accessibilityRole).toBe("button");
    expect(header.props.accessibilityState).toEqual({ expanded: false });
  });

  it("omits the summary line when there is no useful one-liner", () => {
    const text = render(
      <CollapsibleSection id="x" title="Only a title" expanded={false} onToggle={() => {}}>
        <Text>detail</Text>
      </CollapsibleSection>,
    );
    expect(text.split("\n").filter((l) => l !== "⌄")).toEqual(["Only a title"]);
  });
});
