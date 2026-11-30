import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  // 设置页底部显示的版本（构建时间，北京时间）：用来看手机 / iPad / Mac 是不是已经换上最新版（2026-11-30）
  define: { __BUILD_TIME__: JSON.stringify(new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(5, 16).replace("T", " ")) },
  build: mode === "local-preview" ? { rolldownOptions: { output: { codeSplitting: false } } } : undefined,
}));
