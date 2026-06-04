/**
 * bjn-uy-mcp - Servidor MCP para jurisprudencia uruguaya (BJN - Poder Judicial)
 *
 * Fuente: https://bjn.poderjudicial.gub.uy/BJNPUBLICA/busquedaSimple.seam
 * Base de Jurisprudencia Nacional Pública - acceso libre, sin autenticación.
 * Cubre: SCJ, TAC, TAF, TAL y juzgados de primera instancia.
 *
 * Herramientas:
 *   bjn_search  - Buscar sentencias por texto libre
 *   bjn_get     - Obtener una sentencia por ID (si se conoce)
 *
 * Nota técnica: el BJN usa JavaServer Faces (Seam framework). La búsqueda
 * requiere extraer el ViewState del formulario antes de enviar la query.
 * Este comportamiento es frágil: si el Poder Judicial modifica el frontend,
 * el conector puede romperse. Verificar periódicamente.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";

const BJN_BASE = "https://bjn.poderjudicial.gub.uy";
const BUSQUEDA_URL = `${BJN_BASE}/BJNPUBLICA/busquedaSimple.seam`;

// ---------- helpers de scraping ----------

/**
 * Extrae el ViewState del HTML del formulario JSF/Seam.
 * El ViewState es un token que JSF requiere para procesar el POST.
 */
function extractViewState(html: string): string | null {
  const match =
    html.match(/name="javax\.faces\.ViewState"[^>]*value="([^"]+)"/) ??
    html.match(/id="javax\.faces\.ViewState"[^>]*value="([^"]+)"/);
  return match ? match[1] : null;
}

/**
 * Extrae los resultados de la página de resultados del BJN.
 * El HTML usa tablas con clases CSS específicas de la aplicación Seam.
 */
function parseResultados(html: string): Array<{
  id: string;
  tribunal: string;
  fecha: string;
  ficha: string;
  resumen: string;
  url: string;
}> {
  const resultados: ReturnType<typeof parseResultados> = [];

  // Extraer filas de resultados (tr con clase "rich-table-row")
  const rowPattern =
    /<tr[^>]*class="[^"]*rich-table-row[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowPattern.exec(html)) !== null) {
    const row = rowMatch[1];

    // Extraer celdas
    const cells: string[] = [];
    const cellPattern = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellPattern.exec(row)) !== null) {
      const text = cellMatch[1]
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/\s+/g, " ")
        .trim();
      if (text) cells.push(text);
    }

    // Extraer link a la sentencia
    const linkMatch = row.match(/href="([^"]*sentencia[^"]*)"/i);
    const url = linkMatch ? `${BJN_BASE}${linkMatch[1]}` : "";

    // Extraer ID del link (último segmento numérico)
    const idMatch = url.match(/\/(\d+)(?:\?|$)/);
    const id = idMatch ? idMatch[1] : "";

    if (cells.length >= 2) {
      resultados.push({
        id,
        tribunal: cells[0] ?? "",
        fecha: cells[1] ?? "",
        ficha: cells[2] ?? "",
        resumen: cells[3] ?? cells[2] ?? "",
        url,
      });
    }
  }

  return resultados;
}

/**
 * Extrae el texto de una sentencia desde su página de detalle.
 */
function parseSentencia(html: string): {
  tribunal: string;
  numero: string;
  fecha: string;
  texto: string;
} {
  const stripTags = (s: string) =>
    s
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ")
      .trim();

  // Extraer campos de la ficha
  const fieldMatch = (label: string) => {
    const pattern = new RegExp(
      label + "[^:]*:?\\s*</[^>]+>\\s*<[^>]+>([^<]+)",
      "i"
    );
    const m = html.match(pattern);
    return m ? stripTags(m[1]) : "";
  };

  const tribunal = fieldMatch("tribunal") || fieldMatch("órgano");
  const numero = fieldMatch("número") || fieldMatch("ficha");
  const fecha = fieldMatch("fecha");

  // Extraer texto principal (área de contenido)
  const textMatch =
    html.match(/<div[^>]*class="[^"]*sentencia-texto[^"]*"[^>]*>([\s\S]*?)<\/div>/i) ??
    html.match(/<div[^>]*id="[^"]*texto[^"]*"[^>]*>([\s\S]*?)<\/div>/i) ??
    html.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);

  const texto = textMatch ? stripTags(textMatch[1]) : "(Texto no disponible en formato estructurado)";

  return { tribunal, numero, fecha, texto };
}

// ---------- agente MCP ----------

export class BjnMCP extends McpAgent {
  server = new McpServer({
    name: "bjn-uy-mcp",
    version: "1.0.0",
  });

  async init() {
    // ── Herramienta 1: buscar sentencias ──────────────────────────────────────
    this.server.tool(
      "bjn_search",
      `Busca sentencias en la Base de Jurisprudencia Nacional Pública del Poder Judicial de Uruguay.
Cubre: Suprema Corte de Justicia (SCJ), Tribunales de Apelaciones (TAC, TAF, TAL) y juzgados.
Búsqueda por texto libre: términos jurídicos, nombres de normas, materia, partes.

Advertencia: el BJN usa una interfaz web antigua (JavaServer Faces). 
Si el buscador devuelve error, usar acceso directo en bjn.poderjudicial.gub.uy`,
      {
        query: z
          .string()
          .describe(
            "Texto a buscar (ej. 'responsabilidad Estado', 'Ley 15869', 'silencio administrativo')"
          ),
        limite: z
          .number()
          .int()
          .min(1)
          .max(20)
          .default(10)
          .describe("Máximo de resultados (default: 10, max: 20)"),
      },
      async ({ query, limite }) => {
        try {
          // Paso 1: GET al formulario para obtener ViewState
          const getRes = await fetch(BUSQUEDA_URL, {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (compatible; bjn-uy-mcp/1.0; MCP server)",
              Accept: "text/html,application/xhtml+xml",
            },
          });

          if (!getRes.ok) {
            return {
              content: [{
                type: "text",
                text: `[BJN] No se pudo conectar con el portal (HTTP ${getRes.status}).\nAcceso directo: ${BUSQUEDA_URL}`,
              }],
            };
          }

          const getHtml = await getRes.text();
          const viewState = extractViewState(getHtml);

          if (!viewState) {
            return {
              content: [{
                type: "text",
                text: `[BJN] No se pudo extraer el token de sesión del formulario.\nEl portal puede haber cambiado su estructura. Acceso directo: ${BUSQUEDA_URL}`,
              }],
            };
          }

          // Extraer cookies de sesión
          const cookies = getRes.headers.get("set-cookie") ?? "";
          const sessionCookie = cookies
            .split(";")
            .find((c) => c.trim().startsWith("JSESSIONID"))
            ?.split(";")[0] ?? "";

          // Paso 2: POST con la query de búsqueda
          const formData = new URLSearchParams({
            "busquedaSimpleForm:textoBusqueda": query,
            "busquedaSimpleForm:botonBuscar": "Buscar",
            "busquedaSimpleForm_SUBMIT": "1",
            "javax.faces.ViewState": viewState,
          });

          const postRes = await fetch(BUSQUEDA_URL, {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              "User-Agent":
                "Mozilla/5.0 (compatible; bjn-uy-mcp/1.0; MCP server)",
              Cookie: sessionCookie,
              Referer: BUSQUEDA_URL,
            },
            body: formData.toString(),
          });

          if (!postRes.ok) {
            return {
              content: [{
                type: "text",
                text: `[BJN] Error en búsqueda (HTTP ${postRes.status}).\nAcceso directo: ${BUSQUEDA_URL}`,
              }],
            };
          }

          const postHtml = await postRes.text();
          const resultados = parseResultados(postHtml).slice(0, limite);

          if (resultados.length === 0) {
            // Intentar detectar mensaje de "sin resultados" en el HTML
            const sinResultados =
              postHtml.includes("sin resultados") ||
              postHtml.includes("No se encontraron") ||
              postHtml.includes("no se encontr");

            return {
              content: [{
                type: "text",
                text: sinResultados
                  ? `[BJN] Sin resultados para "${query}".\nProbá con términos más generales en: ${BUSQUEDA_URL}`
                  : `[BJN] No se pudieron parsear los resultados para "${query}".\nEl formato del portal puede haber cambiado. Acceso directo: ${BUSQUEDA_URL}`,
              }],
            };
          }

          let output = `## BJN - Resultados para "${query}" (${resultados.length})\n\n`;
          for (const r of resultados) {
            output += `### ${r.tribunal || "Tribunal no identificado"}\n`;
            if (r.fecha) output += `**Fecha:** ${r.fecha}\n`;
            if (r.ficha) output += `**Ficha:** ${r.ficha}\n`;
            if (r.resumen) output += `${r.resumen}\n`;
            if (r.url) output += `**URL:** ${r.url}\n`;
            output += "\n";
          }

          output += `Búsqueda completa: ${BUSQUEDA_URL}`;
          return { content: [{ type: "text", text: output }] };

        } catch (err) {
          return {
            content: [{
              type: "text",
              text: `[BJN] Error al conectar con el portal: ${String(err)}.\nAcceso directo: ${BUSQUEDA_URL}`,
            }],
          };
        }
      }
    );

    // ── Herramienta 2: obtener sentencia por URL directa ──────────────────────
    this.server.tool(
      "bjn_get",
      `Obtiene el texto de una sentencia del BJN a partir de su URL directa.
Útil cuando ya se tiene la URL de una sentencia específica (obtenida de bjn_search o del portal).`,
      {
        url: z
          .string()
          .url()
          .describe("URL completa de la sentencia en el BJN (ej. https://bjn.poderjudicial.gub.uy/...)"),
      },
      async ({ url }) => {
        if (!url.includes("poderjudicial.gub.uy")) {
          return {
            content: [{
              type: "text",
              text: "[BJN] La URL debe ser del dominio poderjudicial.gub.uy",
            }],
          };
        }

        try {
          const res = await fetch(url, {
            headers: {
              "User-Agent": "Mozilla/5.0 (compatible; bjn-uy-mcp/1.0; MCP server)",
              Accept: "text/html,application/xhtml+xml",
            },
          });

          if (!res.ok) {
            return {
              content: [{
                type: "text",
                text: `[BJN] No se pudo obtener la sentencia (HTTP ${res.status}).\nVerificar URL: ${url}`,
              }],
            };
          }

          const html = await res.text();
          const { tribunal, numero, fecha, texto } = parseSentencia(html);

          let output = `## Sentencia BJN\n`;
          if (tribunal) output += `**Tribunal:** ${tribunal}\n`;
          if (numero) output += `**Número/Ficha:** ${numero}\n`;
          if (fecha) output += `**Fecha:** ${fecha}\n`;
          output += `**URL:** ${url}\n\n`;
          output +=
            texto.length > 10000
              ? texto.substring(0, 10000) + "\n\n[... texto truncado. Ver completo en la URL]"
              : texto;

          return { content: [{ type: "text", text: output }] };

        } catch (err) {
          return {
            content: [{
              type: "text",
              text: `[BJN] Error al obtener sentencia: ${String(err)}.\nURL: ${url}`,
            }],
          };
        }
      }
    );
  }
}

// ---------- entry point Cloudflare Workers ----------

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      return BjnMCP.serve("/mcp").fetch(request, env, ctx);
    }

    if (url.pathname === "/" || url.pathname === "") {
      return new Response(
        `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <title>bjn-uy-mcp</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 800px; margin: 50px auto; padding: 20px; }
    code { background: #f4f4f4; padding: 2px 6px; border-radius: 4px; }
    pre { background: #f4f4f4; padding: 15px; border-radius: 8px; }
    .warn { background: #fff3e0; border-left: 4px solid #ff9800; padding: 12px; border-radius: 4px; margin: 16px 0; }
  </style>
</head>
<body>
  <h1>bjn-uy-mcp</h1>
  <p>Servidor MCP para jurisprudencia de la Base de Jurisprudencia Nacional Pública del Poder Judicial de Uruguay.</p>

  <div class="warn">
    <strong>Nota:</strong> Este conector usa scraping del portal BJN (JavaServer Faces).
    Si el Poder Judicial modifica la interfaz, puede dejar de funcionar.
    Fallback: <a href="https://bjn.poderjudicial.gub.uy/BJNPUBLICA/busquedaSimple.seam">acceso directo al BJN</a>.
  </div>

  <h2>Endpoint MCP</h2>
  <pre><code>/mcp</code></pre>

  <h2>Cobertura</h2>
  <ul>
    <li>Suprema Corte de Justicia (SCJ)</li>
    <li>Tribunales de Apelaciones (TAC, TAF, TAL)</li>
    <li>Juzgados de primera instancia (desde 2016)</li>
  </ul>

  <h2>Herramientas</h2>
  <ul>
    <li><strong>bjn_search</strong> - Buscar sentencias por texto libre</li>
    <li><strong>bjn_get</strong> - Obtener sentencia por URL directa</li>
  </ul>

  <h2>Conectar desde Claude.ai</h2>
  <pre><code>Settings → Integrations → Add MCP Server → [URL de este worker]/mcp</code></pre>

  <h2>Fuente</h2>
  <p><a href="https://bjn.poderjudicial.gub.uy">bjn.poderjudicial.gub.uy</a></p>
</body>
</html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    }

    return new Response("Not found", { status: 404 });
  },
};

interface Env {}
