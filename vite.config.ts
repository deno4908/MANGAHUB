import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";

// React.lazy already loads this route after the app starts. Move only its
// static imports into the HTML fetch window, without running any route code.
function preloadCurrentGrid(): Plugin {
  return {
    name: "preload-current-grid",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html, { bundle }) {
        if (!bundle) return;
        const pages: Record<string, string[]> = {};
        for (const file of Object.values(bundle)) {
          if (file.type !== "chunk" || !file.isDynamicEntry) continue;
          // Small routes can share a chunk with no single facade module.
          const names = file.moduleIds.filter(id => id.replaceAll("\\", "/").includes("/src/pages/"))
            .map(id => path.basename(id, ".tsx")).filter(name =>
              ["Index", "MixedBrowseManga", "BrowseManga", "FollowingPage", "BookmarksPage", "HistoryPage", "AnimePage"].includes(name));
          if (!names.length) continue;
          const files = new Set<string>();
          function collect(id: string) {
            const dep = bundle?.[id];
            if (!dep || dep.type !== "chunk" || dep.isEntry || files.has(id)) return;
            files.add(id);
            dep.imports.forEach(collect);
          }
          collect(file.fileName);
          for (const name of names) pages[name] = [...files];
        }
        const manifest = JSON.stringify(pages).replace(/</g, "\\u003c");
        // An inline script after a stylesheet waits for the CSS to arrive.
        // Keep the hint after the charset and before blocking stylesheets.
        return html.replace("<!-- grid-entry -->", () => `<script>(()=>{const s=new URLSearchParams(location.search).get("source");
const a=["anime.mangahub.art","anime.mangahub.cloud"].includes(location.hostname);
const p=a?(location.pathname==="/"||/^\\/(anime|watch|search|bookmarks|following|history)(\\/|$)/.test(location.pathname)?"AnimePage":null):{"/":"Index","/manga":s==="truyenqq"||s==="mangadex"?"BrowseManga":"MixedBrowseManga","/following":"FollowingPage","/bookmarks":"BookmarksPage","/history":"HistoryPage"}[location.pathname];
if(!p||navigator.connection?.saveData)return;
for(const f of (${manifest})[p]||[]){const l=document.createElement("link");l.rel="modulepreload";l.crossOrigin="";l.href="/"+f;l.fetchPriority="low";document.head.append(l)}})();</script>`);
      },
    },
  };
}

function deploymentHtml(domain?: string): Plugin {
  if (domain && !['mangahub.art','mangahub.cloud'].includes(domain)) throw new Error('Unsupported public site domain');
  return {name:'deployment-html-domain',apply:'build',transformIndexHtml:{order:'post',handler(html){
    return domain === 'mangahub.cloud' ? html.replace(/https:\/\/([a-z]+\.)?mangahub\.art(?=[/"'])/g,
      (_,prefix='')=>'https://'+prefix+'mangahub.cloud') : html;
  }}};
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  server: {
    host: "::",
    port: 8080,
    hmr: {
      overlay: false,
    },
  },
  plugins: [react(), preloadCurrentGrid(), deploymentHtml(loadEnv(mode, process.cwd(), 'VITE_').VITE_PUBLIC_SITE_DOMAIN)],
  build: { rollupOptions: { output: { experimentalMinChunkSize: 4096 } } },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
}));
