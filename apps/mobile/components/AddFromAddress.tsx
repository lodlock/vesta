import React, { useState } from "react";
import { ActivityIndicator, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native";
import { inspectAddress, type AddressFile } from "../lib/models/direct-address";
import { formatBytes } from "../lib/models/format";
import { normalizeSha256 } from "../lib/native/file-hash";
import { t } from "../lib/strings";
import { colors, radii, spacing, typography } from "../lib/theme";

/** A model from a direct address: look at the file first, then load it. */
export function AddFromAddress({ onDownload }: {
  onDownload: (file: AddressFile, choice: { displayName: string; quant: string | null; sha256: string | null }) => void;
}) {
  const [address, setAddress] = useState("");
  const [sha, setSha] = useState("");
  const [file, setFile] = useState<AddressFile | null>(null);
  const [name, setName] = useState("");
  const [quant, setQuant] = useState("");
  const [looking, setLooking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checksum = normalizeSha256(sha);

  const look = async () => {
    setLooking(true);
    setError(null);
    setFile(null);
    try {
      const found = await inspectAddress(address);
      setFile(found);
      setName(found.name?.trim() || found.fileName.replace(/\.gguf$/i, ""));
      setQuant("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLooking(false);
    }
  };
  const download = () => {
    if (!file) return;
    if (sha.trim() && !checksum) return setError(t("models.address.shaBad"));
    onDownload(file, {
      displayName: name.trim() || file.fileName.replace(/\.gguf$/i, ""),
      quant: file.quant ?? (quant.trim() || null),
      sha256: checksum,
    });
    setFile(null);
    setAddress("");
    setSha("");
    setError(null);
  };
  const field = (id: string, value: string, change: (v: string) => void, label: string) => (
    <TextInput
      style={styles.input}
      value={value}
      onChangeText={change}
      placeholder={label}
      accessibilityLabel={label}
      placeholderTextColor={colors.textPlaceholder}
      autoCapitalize="none"
      autoCorrect={false}
      testID={`address-${id}`}
    />
  );

  return (
    <View style={styles.card}>
      <Text style={styles.text}>{t("models.address.about")}</Text>
      {field("url", address, (v) => { setAddress(v); setFile(null); }, t("models.address.placeholder"))}
      {field("sha", sha, setSha, t("models.address.sha"))}
      {!file && (
        <TouchableOpacity
          style={styles.button} onPress={() => void look()} disabled={looking || !address.trim()}
          accessibilityRole="button" testID="address-look"
        >
          {looking
            ? <ActivityIndicator size="small" color={colors.onAccent} />
            : <Text style={styles.buttonText}>{t("models.address.look")}</Text>}
        </TouchableOpacity>
      )}
      {error && <Text style={styles.error} testID="address-error">{error}</Text>}
      {file && (
        <View testID="address-file">
          <Text style={styles.text}>{file.fileName}</Text>
          <Text style={styles.hint}>{t("models.address.from", { host: file.host })}</Text>
          <Text style={styles.hint}>
            {file.size === null ? t("models.address.sizeUnknown") : t("models.address.size", { size: formatBytes(file.size) })}
          </Text>
          {file.architecture && <Text style={styles.hint}>{t("models.address.architecture", { value: file.architecture })}</Text>}
          {file.quant && <Text style={styles.hint}>{t("models.address.quant", { value: file.quant })}</Text>}
          {(!file.ranges || file.size === null) && <Text style={styles.hint}>{t("models.address.noRanges")}</Text>}
          {!sha.trim() && <Text style={styles.hint}>{t("models.address.noSha")}</Text>}
          {field("name", name, setName, t("models.address.name"))}
          {!file.quant && field("quant", quant, setQuant, t("models.address.quantAsk"))}
          <TouchableOpacity style={styles.button} onPress={download} accessibilityRole="button" testID="address-download">
            <Text style={styles.buttonText}>{t("models.address.download")}</Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.lg, marginBottom: 12,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
  },
  text: { color: colors.textSecondary, ...typography.bodySmall, lineHeight: 19, marginTop: 6 },
  hint: { color: colors.textMuted, fontSize: 12, marginTop: 6 },
  error: { color: colors.error, fontSize: 13, marginTop: 8 },
  input: {
    backgroundColor: colors.bg, borderRadius: radii.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    paddingHorizontal: 12, paddingVertical: 10, marginTop: spacing.md, color: colors.textPrimary, fontSize: 14,
  },
  button: {
    backgroundColor: colors.accent, borderRadius: radii.sm, minHeight: 44, paddingHorizontal: 16,
    alignItems: "center", justifyContent: "center", alignSelf: "flex-start", marginTop: spacing.md,
  },
  buttonText: { color: colors.onAccent, ...typography.button },
});
