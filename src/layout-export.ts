import { invoke, isTauri } from "@tauri-apps/api/core";

// WKWebView does not download <a download> without a native download handler.
export async function exportLayout(
  contents: string,
  recovery = false,
): Promise<string> {
  if (isTauri()) {
    const path = await invoke<string>("export_layout_backup", {
      contents,
      recovery,
    });
    return "Файл сохранён: " + path;
  }
  const url = URL.createObjectURL(
    new Blob([contents], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = recovery ? "PAcmaHS-recovery.json" : "PAcmaHS-layouts.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "Файл передан браузеру для скачивания.";
}
