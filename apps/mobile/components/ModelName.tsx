import React from "react";
import { Alert, Clipboard, Text, type StyleProp, type TextStyle } from "react-native";
import { CLIPBOARD_MAX_BYTES, utf8ByteLength } from "../lib/diagnostics/clipboard-safe";

/** A card title with touch access to the complete, unmodified name. */
export function ModelName({ name, style }: { name: string; style?: StyleProp<TextStyle> }) {
  const showName = () => {
    Alert.alert("Model name", name, [
      {
        text: "Copy",
        onPress: () => {
          try {
            // Copy the entire value or report failure; never silently clip it.
            if (utf8ByteLength(name) > CLIPBOARD_MAX_BYTES) {
              throw new Error("This model name exceeds the clipboard size limit.");
            }
            Clipboard.setString(name);
          } catch (err) {
            Alert.alert("Could not copy model name", err instanceof Error ? err.message : String(err));
          }
        },
      },
      { text: "Close", style: "cancel" },
    ]);
  };

  return (
    <Text
      style={style}
      numberOfLines={3}
      ellipsizeMode="tail"
      onPress={showName}
      onLongPress={showName}
      accessibilityRole="button"
      accessibilityLabel={name}
      accessibilityHint="Show the full model name and copy it"
    >
      {name}
    </Text>
  );
}
