import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert } from "react-native";
import { press } from "./helpers/press";

const mockListDocuments = jest.fn();
const mockImportAndIndexDocument = jest.fn();
const mockRemoveDocument = jest.fn();
const mockGetDocumentAsync = jest.fn();
const mockNavigate = jest.fn();
let mockGenerating = false;

jest.mock("expo-router", () => ({ useRouter: () => ({ navigate: mockNavigate }) }));
jest.mock("expo-document-picker", () => ({
  getDocumentAsync: (...args: unknown[]) => mockGetDocumentAsync(...args),
}));
jest.mock("../../lib/documents/document-manager", () => ({
  listDocuments: (...args: unknown[]) => mockListDocuments(...args),
  importAndIndexDocument: (...args: unknown[]) => mockImportAndIndexDocument(...args),
  removeDocument: (...args: unknown[]) => mockRemoveDocument(...args),
  EmptyDocumentError: class EmptyDocumentError extends Error {},
}));
jest.mock("../../lib/documents/parsers", () => ({
  classifyDocument: (name: string) => name.endsWith(".txt"),
  UnsupportedDocumentError: class UnsupportedDocumentError extends Error {},
  DocumentParseError: class DocumentParseError extends Error {},
}));
jest.mock("../../lib/llm/embed-engine", () => ({
  EmbeddingModelMissingError: class EmbeddingModelMissingError extends Error {},
}));
jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ language: "en", isGenerating: mockGenerating }),
    { getState: () => ({ language: "en", isGenerating: mockGenerating }) },
  ),
}));

import DocumentsScreen from "../documents";

function allText(tree: ReactTestRenderer): string {
  const collect = (node: unknown): string[] => {
    if (typeof node === "string") return [node];
    if (Array.isArray(node)) return node.flatMap(collect);
    if (node && typeof node === "object" && "children" in (node as object)) {
      return collect((node as { children: unknown }).children);
    }
    return [];
  };
  return collect(tree.toJSON()).join(" | ");
}

describe("DocumentsScreen", () => {
  let tree: ReactTestRenderer;
  let alertSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockGenerating = false;
    mockListDocuments.mockResolvedValue([]);
    mockGetDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: "file:///doc.txt", name: "doc.txt", mimeType: "text/plain", size: 100 }],
    });
    mockImportAndIndexDocument.mockResolvedValue(undefined);
    mockRemoveDocument.mockResolvedValue(undefined);
    alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  });

  afterEach(async () => {
    alertSpy.mockRestore();
    if (tree) await act(async () => { tree.unmount(); });
  });

  it("shows an error with retry instead of the empty message when listing fails", async () => {
    mockListDocuments.mockRejectedValueOnce(new Error("db down"));
    await act(async () => { tree = renderer.create(<DocumentsScreen />); });

    expect(tree.root.findAll((n) => n.props.testID === "documents-error").length).toBeGreaterThan(0);
    expect(allText(tree)).toContain("db down");
    expect(allText(tree)).not.toContain("No documents imported yet.");

    mockListDocuments.mockResolvedValueOnce([
      { id: "d1", filename: "guide.txt", chunkCount: 3, sizeBytes: 2048 },
    ]);
    await press(tree, "documents-retry");
    expect(tree.root.findAll((n) => n.props.testID === "documents-error")).toHaveLength(0);
    expect(allText(tree)).toContain("guide.txt");
  });

  it("imports and removes a document through real button presses", async () => {
    mockListDocuments
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "d1", filename: "doc.txt", chunkCount: 1, sizeBytes: 100 }])
      .mockResolvedValueOnce([]);

    await act(async () => { tree = renderer.create(<DocumentsScreen />); });
    expect(allText(tree)).toContain("No documents imported yet.");

    const importBtn = tree.root.findAll((n) => n.props.onPress && allText({ toJSON: () => n.children } as ReactTestRenderer).includes("Import Document"))[0];
    expect(importBtn).toBeDefined();
    await act(async () => { importBtn.props.onPress(); });
    expect(mockImportAndIndexDocument).toHaveBeenCalledTimes(1);
    expect(allText(tree)).toContain("doc.txt");

    const removeBtn = tree.root.findAll((n) => n.props.onPress && allText({ toJSON: () => n.children } as ReactTestRenderer).includes("Remove"))[0];
    expect(removeBtn).toBeDefined();
    await act(async () => { removeBtn.props.onPress(); });
    expect(alertSpy).toHaveBeenCalledTimes(1);
    await act(async () => { alertSpy.mock.calls[0][2]![1].onPress!(); });
    expect(mockRemoveDocument).toHaveBeenCalledWith("d1");
  });

  it("alerts instead of rejecting when removing a document fails", async () => {
    mockListDocuments.mockResolvedValueOnce([
      { id: "d1", filename: "doc.txt", chunkCount: 1, sizeBytes: 100 },
    ]);
    mockRemoveDocument.mockRejectedValueOnce(new Error("delete failed"));

    await act(async () => { tree = renderer.create(<DocumentsScreen />); });
    const removeBtn = tree.root.findAll((n) => n.props.onPress && allText({ toJSON: () => n.children } as ReactTestRenderer).includes("Remove"))[0];
    await act(async () => { removeBtn.props.onPress(); });
    const onConfirm = alertSpy.mock.calls[0][2]![1].onPress!;
    alertSpy.mockClear();
    await act(async () => { await onConfirm(); });
    expect(alertSpy).toHaveBeenCalledWith(
      "Remove document",
      "Could not remove document: delete failed",
    );
  });
});
