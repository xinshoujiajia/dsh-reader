// The browser runtime entry (`build/pdf.mjs`) ships without a sibling declaration
// file (only `legacy/build/pdf.d.mts` exists); the package's public types describe
// the same browser API, so map the runtime entry onto them for TypeScript.
declare module 'pdfjs-dist/build/pdf.mjs' {
  export * from 'pdfjs-dist'
}
