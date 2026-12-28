import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { AddFromAddress } from "../AddFromAddress";
import { inspectAddress, type AddressFile } from "../../lib/models/direct-address";

jest.mock("../../lib/storage/database", () => ({}));
jest.mock("../../lib/models/direct-address", () => ({ inspectAddress: jest.fn() }));

const FILE: AddressFile = {
  address: "https://h.example/x.gguf?key=secret", url: "https://h.example/x.gguf?key=secret", host: "h.example",
  fileName: "x.gguf", size: null, ranges: false, version: null, name: null, architecture: "llama", quant: null,
};
let tree: ReactTestRenderer;
const onDownload = jest.fn();
const at = (id: string) => tree.root.findAll((n) => n.props.testID === id && (n.props.onPress || n.props.onChangeText))[0];
const type = (id: string, text: string) => act(async () => { at(id).props.onChangeText(text); });
const press = (id: string) => act(async () => { at(id).props.onPress(); });
const words = () => JSON.stringify(tree.toJSON());

beforeEach(async () => {
  onDownload.mockReset();
  (inspectAddress as jest.Mock).mockResolvedValue(FILE);
  await act(async () => { tree = renderer.create(<AddFromAddress onDownload={onDownload} />); });
  await type("address-url", FILE.address);
  await press("address-look");
});
afterEach(() => act(() => tree.unmount()));

it("says beforehand what this server and this file cannot do, and takes the missing facts by hand", async () => {
  for (const said of [/From h\.example/, /does not say how big/, /cannot continue/, /not checked against a known checksum/]) {
    expect(words()).toMatch(said);
  }
  await type("address-name", "My model");
  await type("address-quant", "Q8_0");
  await press("address-download");
  expect(onDownload).toHaveBeenCalledWith(FILE, { displayName: "My model", quant: "Q8_0", sha256: null });
  // Nothing of the address stays on the screen.
  expect(words()).not.toMatch(/secret/);
});

it("does not start with a checksum that is none", async () => {
  await type("address-sha", "abc");
  await press("address-download");
  expect(onDownload).not.toHaveBeenCalled();
  expect(words()).toMatch(/not a SHA-256/);
});
