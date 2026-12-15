declare module 'pdf-parse' {
  interface PdfData {
    text: string;
    numpages: number;
    info?: Record<string, unknown>;
  }
  interface PdfPage {
    pageIndex: number;
    getTextContent(): Promise<{ items: Array<{ str: string; transform: number[] }> }>;
  }
  function pdfParse(dataBuffer: Buffer, options?: { pagerender?: (page: PdfPage) => Promise<string> }): Promise<PdfData>;
  export = pdfParse;
}
