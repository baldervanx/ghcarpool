import '@tanstack/react-table';

declare global {
    const __APP_BUILD_ID__: string;
    const __APP_VERSION_CHECK_ENABLED__: boolean;
}

declare module '@tanstack/react-table' {
    interface ColumnMeta<TData, TValue> {
        isSticky?: boolean;
        width?: string;
    }
}
