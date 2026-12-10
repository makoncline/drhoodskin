import {
  eventBodyLimit,
  mcpBodyLimit,
  readLimitedBody,
  RequestBodyTooLargeError,
} from './requestBody'
import { logActivity } from './activityLog'
import type { ActivityEntry } from '../lib/activity'
import { classifyAgent, normalizeReferrerHost } from '../lib/activity'
import {
  agentGuideMarkdown,
  llmsTxt,
  agentPaths,
  apiCatalogDocument,
  apiIndexPayload,
  bookingPayload,
  callSiteTool,
  contactPayload,
  contentSignalValue,
  formsPayload,
  getFaqResult,
  getServicesResult,
  insurancePayload,
  homepageMarkdown,
  mcpProtocolVersion,
  mcpServerCard,
  officePayload,
  openApiDocument,
  profilePayload,
  searchSiteContent,
  siteCanonical,
  sitemapXml,
  skillArtifacts,
  skillsIndex,
} from '../lib/agentReady'
import { mcpTools } from '../lib/mcpTools'
import { findAppointments, findAppointmentsTool, InvalidVisitError } from './appointments'

export type RequestTasks = { waitUntil(task: Promise<unknown>): void }

type JsonRpcRequest = {
  id?: number | string | null
  method: string
  params?: Record<string, unknown>
}

const knownMcpTools = new Set<string>(mcpTools.map((tool) => tool.name))

function withBaseHeaders(headers: HeadersInit = {}) {
  const responseHeaders = new Headers(headers)
  responseHeaders.set('Content-Signal', contentSignalValue)
  responseHeaders.set('X-Robots-Tag', 'index,follow')
  return responseHeaders
}

function jsonResponse(
  data: unknown,
  init: ResponseInit = {},
  contentType = 'application/json; charset=utf-8',
) {
  const headers = withBaseHeaders(init.headers)
  headers.set('Content-Type', contentType)
  return new Response(JSON.stringify(data, null, 2), {
    ...init,
    headers,
  })
}

function markdownResponse(markdown: string, init: ResponseInit = {}) {
  const headers = withBaseHeaders(init.headers)
  headers.set('Content-Type', 'text/markdown; charset=utf-8')
  headers.set('Vary', 'Accept')
  headers.set('X-Markdown-Tokens', String(Math.max(1, Math.round(markdown.length / 4))))
  return new Response(markdown, {
    ...init,
    headers,
  })
}

function textResponse(text: string, init: ResponseInit = {}) {
  const headers = withBaseHeaders(init.headers)
  headers.set('Content-Type', 'text/plain; charset=utf-8')
  return new Response(text, {
    ...init,
    headers,
  })
}

function xmlResponse(xml: string, init: ResponseInit = {}) {
  const headers = withBaseHeaders(init.headers)
  headers.set('Content-Type', 'application/xml; charset=utf-8')
  return new Response(xml, {
    ...init,
    headers,
  })
}

function wantsMarkdown(acceptHeader: string | null) {
  return (acceptHeader || '').split(',').some((part) => part.trim().startsWith('text/markdown'))
}

function mcpSuccess(id: JsonRpcRequest['id'], result: unknown) {
  return {
    id: id ?? null,
    jsonrpc: '2.0',
    result,
  }
}

function mcpError(id: JsonRpcRequest['id'], code: number, message: string, status = 400) {
  return jsonResponse(
    {
      error: {
        code,
        message,
      },
      id: id ?? null,
      jsonrpc: '2.0',
    },
    { status },
  )
}

async function handleMcpRequest(request: Request, ctx: RequestTasks, via: 'webmcp' | undefined) {
  let body: unknown

  try {
    body = JSON.parse(await readLimitedBody(request, mcpBodyLimit))
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return textResponse('Request body too large.', { status: 413 })
    }
    return mcpError(null, -32700, 'Invalid JSON request body', 400)
  }

  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    !('method' in body) ||
    typeof body.method !== 'string'
  ) {
    return mcpError(null, -32600, 'Invalid Request', 400)
  }
  const rpcRequest = body as JsonRpcRequest

  const headers = withBaseHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'MCP-Protocol-Version': mcpProtocolVersion,
  })

  if (rpcRequest.method.startsWith('notifications/')) {
    return new Response(null, { status: 202 })
  }

  if (rpcRequest.method === 'initialize') {
    return new Response(
      JSON.stringify(
        mcpSuccess(rpcRequest.id, {
          capabilities: {
            tools: {
              listChanged: false,
            },
          },
          instructions:
            'Use these read-only tools for public information about Dr. Channing Hood and the Golden office. Booking is handled on the official U.S. Dermatology Partners pages linked by the tools.',
          protocolVersion: mcpProtocolVersion,
          serverInfo: {
            name: 'drhoodskin-mcp',
            title: 'Dr Hood Skin Read-Only MCP Server',
            version: '1.0.0',
          },
        }),
        null,
        2,
      ),
      { headers },
    )
  }

  if (rpcRequest.method === 'tools/list') {
    return new Response(
      JSON.stringify(
        mcpSuccess(rpcRequest.id, {
          tools: mcpTools,
        }),
        null,
        2,
      ),
      { headers },
    )
  }

  if (rpcRequest.method === 'tools/call') {
    const toolName = typeof rpcRequest.params?.name === 'string' ? rpcRequest.params.name : null

    if (!toolName) {
      return mcpError(rpcRequest.id, -32602, 'Missing tool name', 400)
    }

    if (!knownMcpTools.has(toolName)) {
      return mcpError(rpcRequest.id, -32601, `Unknown tool: ${toolName}`)
    }

    ctx.waitUntil(
      logActivity(request, {
        k: 'mcp',
        p: agentPaths.mcpEndpoint,
        tool: toolName,
        via,
      }),
    )

    try {
      const toolArguments = rpcRequest.params?.arguments as Record<string, unknown> | undefined
      const result =
        toolName === 'find_appointments'
          ? await findAppointmentsTool(toolArguments)
          : callSiteTool(toolName, toolArguments)

      return new Response(JSON.stringify(mcpSuccess(rpcRequest.id, result), null, 2), {
        headers,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown MCP tool error'
      return mcpError(rpcRequest.id, -32601, message)
    }
  }

  if (rpcRequest.method === 'ping') {
    return new Response(JSON.stringify(mcpSuccess(rpcRequest.id, {}), null, 2), {
      headers,
    })
  }

  return mcpError(rpcRequest.id, -32601, 'Method not found')
}

const loggedPaths = new Set<string>(['/', '/book', ...Object.values(agentPaths)])
const trackedEvents =
  /^(?:(?:hero|closing|header|sticky|visit)_(?:schedule|scheduler|book_page|callback|call)_click|directions_click|press_click|review_outbound_click|forms_click|insurance_source_click|faq_expand|book_(?:early_)?schedule_click|book_scheduler_click|book_call_click|book_callback_click|book_filter_change|book_visit_switch|book_switch_note_click|book_page_view)$/

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function browserPayload(body: string) {
  try {
    const value: unknown = JSON.parse(body)
    if (isRecord(value) && 'type' in value) return value
  } catch {
    return
  }
}

function browserEvent(value: Record<string, unknown>) {
  const {
    type,
    path,
    visitorId,
    sessionId,
    returning,
    viewport,
    displayMode,
    activeSeconds,
    actions,
    referrerHost,
  } = value
  if (
    (type !== 'page_view' && type !== 'session_end') ||
    (path !== '/' && path !== '/book') ||
    typeof visitorId !== 'string' ||
    !uuid.test(visitorId) ||
    typeof sessionId !== 'string' ||
    !uuid.test(sessionId) ||
    typeof returning !== 'boolean' ||
    (viewport !== 'mobile' && viewport !== 'desktop') ||
    (displayMode !== undefined && displayMode !== 'browser' && displayMode !== 'pwa') ||
    (referrerHost != null &&
      (typeof referrerHost !== 'string' || !/^[a-z0-9.-]{1,100}$/i.test(referrerHost))) ||
    (activeSeconds === undefined && type === 'session_end') ||
    (activeSeconds !== undefined &&
      (typeof activeSeconds !== 'number' ||
        !Number.isInteger(activeSeconds) ||
        activeSeconds < 0 ||
        activeSeconds > 86400))
  )
    return
  const acts: ActivityEntry['acts'] = []
  if (actions !== undefined) {
    if (!Array.isArray(actions) || actions.length > 50) return
    for (const action of actions) {
      if (!isRecord(action)) return
      const { kind, target } = action
      if (
        typeof kind !== 'string' ||
        !trackedEvents.test(kind) ||
        (target !== undefined &&
          (typeof target !== 'string' || !/^[a-z0-9:_-]{1,48}$/i.test(target)))
      )
        return
      acts.push({ kind, target })
    }
  }
  return {
    k: 'browser',
    p: path,
    bt: type,
    vid: visitorId.toLowerCase(),
    sid: sessionId.toLowerCase(),
    ret: returning,
    vp: viewport,
    dm: displayMode,
    sec: activeSeconds,
    r: referrerHost
      ? normalizeReferrerHost('https://' + referrerHost, 'drhoodskin.com')
      : undefined,
    acts: acts.length ? acts : undefined,
  } as const
}

export async function handlePublicRequest(request: Request, ctx: RequestTasks) {
  const url = new URL(request.url, siteCanonical)
  const pathname = url.pathname
  const method = request.method
  const acceptHeader = request.headers.get('accept')

  if (method === 'GET' && loggedPaths.has(pathname)) {
    ctx.waitUntil(
      logActivity(request, {
        k: 'request',
        p: pathname,
        md: wantsMarkdown(acceptHeader) || undefined,
      }),
    )
  }

  if (pathname === '/api/events') {
    if (method !== 'POST') return textResponse('Use POST.', { status: 405 })
    let body: string
    try {
      body = await readLimitedBody(request, 4096)
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return textResponse('Request body too large.', { status: 413 })
      }
      throw error
    }
    const mediaType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    const payload =
      !mediaType || mediaType === 'text/plain' || mediaType === 'application/json'
        ? browserPayload(body)
        : undefined
    if (!payload && new TextEncoder().encode(body).byteLength > eventBodyLimit) {
      return textResponse('Request body too large.', { status: 413 })
    }
    if (classifyAgent(request.headers.get('user-agent') ?? '').a === 'human') {
      const eventName = /^\{"e":"([a-z_]{3,40})"\}$/.exec(body)?.[1]
      const browser = payload && browserEvent(payload)
      if (browser) ctx.waitUntil(logActivity(request, browser))
      else if (eventName && trackedEvents.test(eventName)) {
        ctx.waitUntil(logActivity(request, { k: 'event', p: '/', e: eventName }))
      }
    }
    return new Response(null, { status: 204 })
  }

  if (pathname === '/' || pathname === '') {
    if (wantsMarkdown(acceptHeader)) {
      return markdownResponse(homepageMarkdown)
    }

    return
  }

  if (method === 'GET' && pathname === '/robots.txt') {
    return textResponse(
      `User-agent: *\nDisallow:\nSitemap: ${siteCanonical}sitemap.xml\nContent-Signal: ${contentSignalValue}\n`,
    )
  }

  if (method === 'GET' && pathname === agentPaths.sitemap) {
    return xmlResponse(sitemapXml)
  }

  if (method === 'GET' && pathname === agentPaths.apiCatalog) {
    return jsonResponse(apiCatalogDocument, {}, 'application/linkset+json; charset=utf-8')
  }

  if (method === 'GET' && pathname === agentPaths.llmsTxt) {
    return markdownResponse(llmsTxt)
  }

  if (method === 'GET' && pathname === agentPaths.agentGuide) {
    return markdownResponse(agentGuideMarkdown)
  }

  if (method === 'GET' && pathname === agentPaths.skillsIndex) {
    return jsonResponse(skillsIndex)
  }

  if (method === 'GET' && pathname.startsWith('/.well-known/agent-skills/')) {
    const matchingSkill = skillArtifacts.find(
      (skill) => `/.well-known/agent-skills/${skill.slug}/SKILL.md` === pathname,
    )

    if (matchingSkill) {
      return markdownResponse(matchingSkill.text)
    }
  }

  if (method === 'GET' && pathname === agentPaths.mcpServerCard) {
    return jsonResponse(mcpServerCard)
  }

  if (method === 'GET' && pathname === agentPaths.openApi) {
    return jsonResponse(openApiDocument, {}, 'application/openapi+json; charset=utf-8')
  }

  if (method === 'GET' && pathname === agentPaths.apiIndex) {
    return jsonResponse(apiIndexPayload)
  }

  if (method === 'GET' && pathname === agentPaths.status) {
    return jsonResponse({
      lastReviewed: profilePayload.reviewedAt,
      site: siteCanonical,
      status: 'ok',
      surfaces: {
        apiCatalog: agentPaths.apiCatalog,
        mcp: agentPaths.mcpEndpoint,
        skills: agentPaths.skillsIndex,
      },
    })
  }

  if (method === 'GET' && pathname === agentPaths.profile) {
    return jsonResponse(profilePayload)
  }

  if (method === 'GET' && pathname === agentPaths.office) {
    return jsonResponse(officePayload)
  }

  if (method === 'GET' && pathname === agentPaths.contact) {
    return jsonResponse(contactPayload)
  }

  if (method === 'GET' && pathname === agentPaths.forms) {
    return jsonResponse(formsPayload)
  }

  if (method === 'GET' && pathname === agentPaths.insurance) {
    return jsonResponse(insurancePayload)
  }

  if (method === 'GET' && pathname === agentPaths.services) {
    return jsonResponse(getServicesResult(url.searchParams.get('category') || undefined))
  }

  if (method === 'GET' && pathname === agentPaths.faq) {
    return jsonResponse(getFaqResult(url.searchParams.get('question') || undefined))
  }

  if (method === 'GET' && pathname === agentPaths.booking) {
    return jsonResponse(bookingPayload)
  }

  if (method === 'GET' && pathname === agentPaths.appointments) {
    try {
      return jsonResponse(
        await findAppointments({
          visit: url.searchParams.get('visit') ?? undefined,
          days: url.searchParams.getAll('days'),
          times: url.searchParams.getAll('times'),
          avoid: url.searchParams.getAll('avoid'),
          limit: url.searchParams.get('limit') ?? undefined,
        }),
      )
    } catch (error) {
      if (error instanceof InvalidVisitError) {
        return jsonResponse({ error: error.message }, { status: 400 })
      }
      return jsonResponse(
        {
          error: 'Open times could not be loaded.',
          officialCalendar: bookingPayload.booking.schedulerHref,
          phone: contactPayload.phoneDisplay,
        },
        { status: 502 },
      )
    }
  }

  if (method === 'GET' && pathname === agentPaths.search) {
    const limitParam = Number(url.searchParams.get('limit') || '8')
    const limit = Number.isFinite(limitParam) ? limitParam : 8
    return jsonResponse(searchSiteContent(url.searchParams.get('q') || undefined, limit))
  }

  if (pathname === agentPaths.mcpEndpoint) {
    if (method === 'POST') {
      return handleMcpRequest(
        request,
        ctx,
        url.searchParams.get('via') === 'webmcp' ? 'webmcp' : undefined,
      )
    }

    return textResponse(
      'Use POST JSON-RPC requests against this endpoint after reading the MCP server card.',
      { status: 405 },
    )
  }
}
