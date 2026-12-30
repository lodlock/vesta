// Shared test helper that refuses to interact with missing or disabled controls.

import { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

function isDisabled(node: ReactTestInstance): boolean {
  if (node.props.disabled === true) return true;
  if (node.props.accessibilityState?.disabled === true) return true;
  return false;
}

function findControl(tree: ReactTestRenderer, testID: string, prop: string): ReactTestInstance {
  const matches = tree.root.findAll((n) => n.props.testID === testID && typeof n.props[prop] === "function");
  if (matches.length === 0) {
    throw new Error(`Control "${testID}" with handler "${prop}" was not found.`);
  }
  const target = matches[0];
  if (isDisabled(target)) {
    throw new Error(`Control "${testID}" is disabled and cannot be operated.`);
  }
  return target;
}

/** Presses a button/touchable by testID, failing if it is missing or disabled. */
export async function press(tree: ReactTestRenderer, testID: string): Promise<void> {
  const node = findControl(tree, testID, "onPress");
  await act(async () => {
    await node.props.onPress();
  });
}

/** Toggles a Switch by testID, failing if it is missing or disabled. */
export async function toggle(tree: ReactTestRenderer, testID: string, value: boolean): Promise<void> {
  const node = findControl(tree, testID, "onValueChange");
  await act(async () => {
    await node.props.onValueChange(value);
  });
}

/** Enters text into a TextInput by testID, failing if it is missing or disabled. */
export async function typeText(tree: ReactTestRenderer, testID: string, text: string): Promise<void> {
  const node = findControl(tree, testID, "onChangeText");
  if (node.props.editable === false) {
    throw new Error(`Input "${testID}" is not editable.`);
  }
  await act(async () => {
    await node.props.onChangeText(text);
  });
}

/** Asserts that a control exists and is disabled (cannot be pressed). */
export function expectDisabled(tree: ReactTestRenderer, testID: string, prop = "onPress"): void {
  const matches = tree.root.findAll((n) => n.props.testID === testID && typeof n.props[prop] === "function");
  if (matches.length === 0) {
    throw new Error(`Control "${testID}" with handler "${prop}" was not found.`);
  }
  if (!isDisabled(matches[0])) {
    throw new Error(`Expected control "${testID}" to be disabled.`);
  }
}
