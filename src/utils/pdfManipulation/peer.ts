import { loadPeer } from "../loadPeerDepend";

type PdfLibPeer = typeof import("pdf-lib");
type FontkitPeer = typeof import("@pdf-lib/fontkit");
type FontkitModule = FontkitPeer & { default?: FontkitPeer };

let pdfLibModule: PdfLibPeer | undefined;
let fontkitModule: FontkitPeer | undefined;

export async function pdfLib(): Promise<PdfLibPeer> {
  pdfLibModule ??= await loadPeer<PdfLibPeer>("pdf-lib", "PDF creation");
  return pdfLibModule;
}

export async function fontkit(): Promise<FontkitPeer> {
  if (!fontkitModule) {
    const mod = await loadPeer<FontkitModule>(
      "@pdf-lib/fontkit",
      "PDF creation",
    );
    fontkitModule = mod.default ?? mod;
  }
  return fontkitModule;
}
