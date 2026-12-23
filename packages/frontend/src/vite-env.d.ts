/// <reference types="vite/client" />

declare const __APP_BUILD_ID__: string;
declare const __APP_VERSION_CHECK_ENABLED__: boolean;

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_USE_FIREBASE_EMULATOR?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
