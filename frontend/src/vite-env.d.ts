/// <reference types="vite/client" />

declare const __APP_VERSION__: string;
declare const __APP_BUILD_TIME__: string;

declare module '*/wowk-digital-footer.js' {
  export interface WowkDigitalFooterOptions {
    siteName?: string;
    container?: string;
    brandName?: string;
    brandUrl?: string;
    showHubLink?: boolean;
    hubUrl?: string;
    theme?: 'auto' | 'dark' | 'light';
  }
  const WowkDigitalFooter: {
    init(options?: WowkDigitalFooterOptions): { element: HTMLElement; activeTheme: string };
  };
  export default WowkDigitalFooter;
}

interface Window {
  WowkDigitalFooter?: {
    init(options?: {
      siteName?: string;
      container?: string;
      brandName?: string;
      brandUrl?: string;
      showHubLink?: boolean;
      hubUrl?: string;
      theme?: 'auto' | 'dark' | 'light';
    }): { element: HTMLElement; activeTheme: string };
  };
}
