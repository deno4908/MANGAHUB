// Ask this chapter's own reader module where each strip belongs.
import { pathToFileURL } from "node:url";

const [decoderFile, key, widthArg, heightArg] = process.argv.slice(2);
const width = Number(widthArg);
const height = Number(heightArg);
if (!decoderFile || !key || !Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
  throw new Error("bad slice args");
}

globalThis.window = globalThis;
globalThis.self = globalThis;
globalThis.document = {
  cookie: "",
  referrer: "https://damconuong.cafe/",
  createElement: () => ({ style: {}, width: 0, height: 0, getContext: () => null }),
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: () => null,
};
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { userAgent: "Mozilla/5.0", language: "vi", webdriver: false, platform: "Win32" },
});
Object.defineProperty(globalThis, "location", {
  configurable: true,
  value: new URL("https://damconuong.cafe/"),
});

const decoder = (await import(pathToFileURL(decoderFile).href)).default;
if (!decoder || typeof decoder.paint !== "function") {
  throw new Error("reader module has no paint()");
}
const rects = [];
const canvas = {
  width: 0,
  height: 0,
  getContext() {
    return {
      set imageSmoothingEnabled(_value) {},
      drawImage: (...args) => {
        const nums = args.slice(1, 9).map(Number);
        if (nums.length === 8 && nums.every(Number.isFinite)) rects.push(nums);
      },
    };
  },
};
await decoder.paint(canvas, { width, height, naturalWidth: width, naturalHeight: height }, key);
if (!rects.length) throw new Error("reader paint returned no strips");
process.stdout.write(JSON.stringify(rects));
