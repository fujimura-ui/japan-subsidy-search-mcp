/**
 * hojokin-mcp コアロジック
 * ローカル版（stdio / index.ts）とリモート版（Cloudflare Workers / worker.ts）で共有する。
 * データソース: デジタル庁 jGrants 公開API（認証不要・無料）
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const API_BASE = "https://api.jgrants-portal.go.jp/exp";
const PORTAL_BASE = "https://www.jgrants-portal.go.jp/subsidy";

export const SERVER_INFO = { name: "hojokin-mcp", version: "0.2.0" };

// ---------- 整形ユーティリティ ----------

function toJst(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return d.toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function daysLeft(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const end = new Date(iso).getTime();
  if (isNaN(end)) return null;
  return Math.ceil((end - Date.now()) / (24 * 60 * 60 * 1000));
}

function fmtAmount(yen: number | null | undefined): string {
  if (!yen || yen <= 0) return "上限額の記載なし（詳細を確認）";
  if (yen >= 100_000_000) return `${(yen / 100_000_000).toLocaleString("ja-JP")}億円`;
  if (yen >= 10_000) return `${(yen / 10_000).toLocaleString("ja-JP")}万円`;
  return `${yen.toLocaleString("ja-JP")}円`;
}

/** jGrantsの詳細説明はリッチテキストHTMLなので、AIが読みやすいプレーンテキストへ変換する */
function stripHtml(html: string | null | undefined): string {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "・")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function fetchJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    throw new Error(`jGrants APIエラー: HTTP ${res.status}（URL: ${url}）`);
  }
  return res.json();
}

function toSummary(r: any) {
  return {
    id: r.id,
    title: r.title,
    target_area: r.target_area_search ?? null,
    target_employees: r.target_number_of_employees ?? null,
    max_amount: fmtAmount(r.subsidy_max_limit),
    acceptance_start: toJst(r.acceptance_start_datetime),
    acceptance_end: toJst(r.acceptance_end_datetime),
    days_until_deadline: daysLeft(r.acceptance_end_datetime),
    detail_page: `${PORTAL_BASE}/${r.id}`,
  };
}

async function searchOnce(
  keyword: string,
  acceptance: boolean,
  area?: string
): Promise<any[]> {
  const params = new URLSearchParams({
    keyword,
    sort: "acceptance_end_datetime",
    order: "ASC",
    acceptance: acceptance ? "1" : "0",
  });
  if (area) params.set("target_area_search", area);
  const json = await fetchJson(`${API_BASE}/v1/public/subsidies?${params}`);
  return json.result ?? [];
}

// ---------- ツール登録（サーバー本体から呼ぶ） ----------

/**
 * @param onToolCall 課金など、ツール実行前に呼ぶフック（Apify版で使用。省略可）
 */
export function registerTools(
  server: McpServer,
  onToolCall?: (toolName: string) => Promise<void>
): void {
  server.registerTool(
    "search_subsidies",
    {
      title: "日本の補助金・助成金を検索",
      description:
        "日本政府の公式データベース（jGrants）から補助金・助成金をリアルタイム検索する。" +
        "募集中の案件を締切が近い順に返す。都道府県を指定すると、その地域限定の補助金と全国対象の補助金の両方を返す。" +
        "各結果には申請ページURL・上限額・締切までの残り日数が含まれる。",
      inputSchema: {
        keyword: z
          .string()
          .min(2)
          .describe("検索キーワード（2文字以上。例: IT導入 / 省エネ / 創業 / 賃上げ / 観光）"),
        prefecture: z
          .string()
          .optional()
          .describe("都道府県名で絞り込み（例: 東京都 / 大阪府）。省略時は全地域"),
        only_accepting: z
          .boolean()
          .default(true)
          .describe("trueなら現在募集中の案件のみ（デフォルト）。falseで過去・予定分も含む"),
        max_results: z.number().int().min(1).max(50).default(10).describe("最大件数（1〜50）"),
      },
    },
    async ({ keyword, prefecture, only_accepting, max_results }) => {
      await onToolCall?.("search_subsidies");
      // 都道府県指定時は「地域限定」と「全国対象」を並行検索してマージする
      const queries = prefecture
        ? [searchOnce(keyword, only_accepting, prefecture), searchOnce(keyword, only_accepting, "全国")]
        : [searchOnce(keyword, only_accepting)];
      const settled = await Promise.allSettled(queries);
      const failed = settled.filter((s) => s.status === "rejected");
      if (failed.length === settled.length) {
        throw new Error(
          (failed[0] as PromiseRejectedResult).reason?.message ?? "検索に失敗しました"
        );
      }
      const seen = new Set<string>();
      const merged = settled
        .flatMap((s) => (s.status === "fulfilled" ? s.value : []))
        .filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)))
        .sort(
          (a, b) =>
            new Date(a.acceptance_end_datetime ?? "2999-01-01").getTime() -
            new Date(b.acceptance_end_datetime ?? "2999-01-01").getTime()
        );

      const results = merged.slice(0, max_results).map(toSummary);

      // 指定地域で0件でも他地域に案件があれば教える（エージェントが次の一手を打てるように）
      let other_areas: { total: number; examples: any[] } | undefined;
      if (merged.length === 0 && prefecture) {
        try {
          const nationwide = await searchOnce(keyword, only_accepting);
          if (nationwide.length > 0) {
            other_areas = {
              total: nationwide.length,
              examples: nationwide.slice(0, 5).map(toSummary),
            };
          }
        } catch {
          // フォールバック失敗は無視（本検索の結果は返せるため）
        }
      }

      const payload = {
        query: { keyword, prefecture: prefecture ?? "指定なし", only_accepting },
        total_found: merged.length,
        returned: results.length,
        results,
        ...(other_areas ? { other_areas } : {}),
        hint:
          results.length > 0
            ? "詳細な応募資格・補助率はget_subsidy_detailツールにidを渡して確認してください。"
            : other_areas
              ? `「${prefecture}」と全国対象では0件ですが、他の地域限定では${other_areas.total}件あります（other_areas参照）。`
              : "ヒットなし。キーワードを短く一般的な語（例: 設備 / 創業 / 販路）に変えて再検索してください。",
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
    }
  );

  server.registerTool(
    "get_subsidy_detail",
    {
      title: "補助金の詳細を取得",
      description:
        "補助金IDを指定して、目的・応募資格・補助率・応募期間・問い合わせ先などの詳細情報を取得する。" +
        "IDはsearch_subsidiesの結果に含まれる。",
      inputSchema: {
        id: z.string().min(1).max(18).describe("補助金ID（例: a0WJ200000CDczHMAT）"),
      },
    },
    async ({ id }) => {
      await onToolCall?.("get_subsidy_detail");
      const json = await fetchJson(
        `${API_BASE}/v2/public/subsidies/id/${encodeURIComponent(id)}`
      );
      const r = json.result?.[0];
      if (!r) {
        return {
          content: [{ type: "text" as const, text: `ID「${id}」の補助金は見つかりませんでした。` }],
          isError: true,
        };
      }
      // 応募期間は公募回（workflow）ごとに定義されるため、締切が未来の回を優先して整形する
      const rounds = (r.workflow ?? []).map((w: any) => ({
        target_area: w.target_area_search ?? null,
        acceptance_start: toJst(w.acceptance_start_datetime),
        acceptance_end: toJst(w.acceptance_end_datetime),
        days_until_deadline: daysLeft(w.acceptance_end_datetime),
        project_end_deadline: toJst(w.project_end_deadline),
      }));
      const current =
        rounds.find((w: any) => (w.days_until_deadline ?? -1) >= 0) ?? rounds[0] ?? null;
      const payload = {
        id: r.id,
        title: r.title,
        catch_phrase: r.subsidy_catch_phrase ?? null,
        description: stripHtml(r.detail),
        max_amount: fmtAmount(r.subsidy_max_limit),
        subsidy_rate: r.subsidy_rate ?? null,
        target_employees: r.target_number_of_employees ?? null,
        industry: r.industry ?? null,
        use_purpose: r.use_purpose ?? null,
        current_round: current,
        all_rounds: rounds,
        official_page: r.front_subsidy_detail_page_url ?? `${PORTAL_BASE}/${r.id}`,
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
    }
  );
}
