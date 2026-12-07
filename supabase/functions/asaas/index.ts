// Siscon — integração com o Asaas (Edge Function do Supabase)
// Etapa 1: leitura — saldo da conta e conferência de assinaturas/boletos em aberto.
// Etapa 2: ajustes aprovados pelo usuário — valor/descrição de boleto PENDENTE e valor da assinatura.
//
// Secrets (Supabase → Edge Functions → Secrets):
//   ASAAS_API_KEY   chave da API do Asaas (obrigatória; nunca vai para o front nem para o Git)
//   ASAAS_BASE_URL  opcional; padrão produção. Com a ponte de IP fixo: https://<ip-com-hifens>.sslip.io/v3
//   ASAAS_PONTE_TOKEN  token da ponte de IP fixo (ponte-asaas/instalar.sh); vazio = chama o Asaas direto
//
// Chamada pelo front (usuário logado): supabase.functions.invoke('asaas', { body: { acao: 'saldo' | 'conferencia' } })

const ASAAS = (Deno.env.get('ASAAS_BASE_URL') || 'https://api.asaas.com/v3').replace(/\/$/, '')
const CHAVE = Deno.env.get('ASAAS_API_KEY') || ''
const PONTE = Deno.env.get('ASAAS_PONTE_TOKEN') || ''

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-region',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const resposta = (corpo: unknown, status = 200) =>
  new Response(JSON.stringify(corpo), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

/** Só usuários logados no Siscon (confere o token no Auth do próprio Supabase) */
async function usuarioLogado(req: Request) {
  const auth = req.headers.get('Authorization') || ''
  if (!auth.startsWith('Bearer ')) return false
  const apikey = req.headers.get('apikey') || Deno.env.get('SUPABASE_ANON_KEY') || ''
  const r = await fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1/user`, { headers: { Authorization: auth, apikey } })
  if (!r.ok) return false
  const u = await r.json().catch(() => null)
  return !!u?.id
}

/** De onde a função está saindo (para diagnosticar bloqueio de IP/país no Asaas) */
async function origem() {
  if (PONTE) return `saída pela ponte de IP fixo (${new URL(ASAAS).hostname})`
  try {
    const i = await (await fetch('https://ipinfo.io/json')).json()
    return `saída: IP ${i.ip}, ${i.city || ''}/${i.country || '?'}, região Supabase ${Deno.env.get('SB_REGION') || '?'}`
  } catch { return `região Supabase ${Deno.env.get('SB_REGION') || '?'}` }
}

async function asaasGet(caminho: string, metodo = 'GET', corpo?: unknown) {
  const r = await fetch(ASAAS + caminho, {
    method: metodo, ...(corpo ? { body: JSON.stringify(corpo) } : {}),
    headers: { access_token: CHAVE, 'User-Agent': 'Siscon-Orgacon', 'Content-Type': 'application/json', ...(PONTE ? { 'X-Ponte-Token': PONTE, 'X-Asaas-Key': CHAVE } : {}) },
  })
  const txt = await r.text()
  if (r.status === 403) throw new Error(`Asaas respondeu 403: ${txt.slice(0, 300)} — ${await origem()}`)
  if (!r.ok) throw new Error(`Asaas respondeu ${r.status}: ${txt.slice(0, 300)} — ${await origem()}`)
  return JSON.parse(txt)
}

/** Percorre todas as páginas de uma listagem do Asaas (100 por página) */
async function asaasTodos(caminho: string) {
  const sep = caminho.includes('?') ? '&' : '?'
  const itens: Record<string, unknown>[] = []
  for (let offset = 0; offset < 20000; offset += 100) {
    const p = await asaasGet(`${caminho}${sep}limit=100&offset=${offset}`)
    itens.push(...(p.data || []))
    if (!p.hasMore) break
  }
  return itens
}

type Obj = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

/** Chave de serviço do próprio Supabase (automática nas Edge Functions): grava o recálculo em asaas_cobrancas */
function chaveServico(): string {
  const legado = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (legado) return legado
  try { const k = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}'); return k.default || Object.values(k)[0] as string || '' }
  catch { return '' }
}
async function banco(caminho: string, metodo = 'GET', corpo?: unknown, extra: Record<string, string> = {}) {
  const chave = chaveServico()
  const headers: Record<string, string> = { apikey: chave, 'Content-Type': 'application/json', ...extra }
  if (!chave.startsWith('sb_secret_')) headers.Authorization = `Bearer ${chave}`
  const r = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/${caminho}`, { method: metodo, headers, ...(corpo ? { body: JSON.stringify(corpo) } : {}) })
  if (!r.ok) throw new Error(`Banco respondeu ${r.status}: ${(await r.text()).slice(0, 200)}`)
  const t = await r.text()
  return t ? JSON.parse(t) : null
}
const r2 = (n: number) => Math.round(n * 100) / 100
const diasEntre = (a: string, b: string) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000)

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  try {
    if (!(await usuarioLogado(req))) return resposta({ erro: 'Não autorizado' }, 401)
    if (!CHAVE) return resposta({ erro: 'ASAAS_API_KEY não configurada nos Secrets do Supabase' }, 500)
    const corpoReq = await req.json().catch(() => ({}))
    const { acao } = corpoReq

    if (acao === 'saldo') {
      // saldo disponível + "confirmado": pagamentos já confirmados que ainda não caíram na conta (status CONFIRMED)
      const [b, conf] = await Promise.all([asaasGet('/finance/balance'), asaasTodos('/payments?status=CONFIRMED')])
      const confirmado = (conf as Obj[]).reduce((t, p) => t + Number(p.netValue ?? p.value ?? 0), 0)
      return resposta({ saldo: Number(b.balance ?? 0), confirmado: Math.round(confirmado * 100) / 100, qtdConfirmado: conf.length })
    }

    if (acao === 'conferencia') {
      const [clientes, assinaturas, pendentes, vencidas] = await Promise.all([
        asaasTodos('/customers'),
        asaasTodos('/subscriptions?status=ACTIVE'),
        asaasTodos('/payments?status=PENDING'),
        asaasTodos('/payments?status=OVERDUE'),
      ])
      const porId = new Map((clientes as Obj[]).map(c => [c.id, c]))
      const cli = (id: string) => { const c = porId.get(id) || {}; return { nome: c.name || '', cpfCnpj: (c.cpfCnpj || '').replace(/\D/g, '') } }
      return resposta({
        assinaturas: (assinaturas as Obj[]).map(s => ({
          id: s.id, cliente_asaas: s.customer, ...cli(s.customer), valor: Number(s.value), proximo_vencimento: s.nextDueDate,
          descricao: s.description || '', forma: s.billingType, ciclo: s.cycle,
        })),
        cobrancas: ([...pendentes, ...vencidas] as Obj[]).map(p => ({
          id: p.id, assinatura: p.subscription || null, cliente_asaas: p.customer, ...cli(p.customer), valor: Number(p.value),
          vencimento: p.dueDate, status: p.status, descricao: p.description || '', link: p.invoiceUrl || null,
        })),
      })
    }

    // Ajustes de boletos (mais rápido): só assinaturas ativas e boletos PENDENTES que ainda não venceram
    if (acao === 'ajustes') {
      const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' })
      const [assinaturas, pendentes] = await Promise.all([
        asaasTodos('/subscriptions?status=ACTIVE'),
        asaasTodos(`/payments?status=PENDING&dueDate%5Bge%5D=${hoje}`),
      ])
      return resposta({
        assinaturas: (assinaturas as Obj[]).map(s => ({
          id: s.id, cliente_asaas: s.customer, nome: '', cpfCnpj: '', valor: Number(s.value), proximo_vencimento: s.nextDueDate,
          descricao: s.description || '', forma: s.billingType, ciclo: s.cycle,
        })),
        cobrancas: (pendentes as Obj[]).map(p => ({
          id: p.id, assinatura: p.subscription || null, cliente_asaas: p.customer, nome: '', cpfCnpj: '', valor: Number(p.value),
          vencimento: p.dueDate, status: p.status, descricao: p.description || '', link: p.invoiceUrl || null,
        })),
      })
    }

    // Link do PDF de UM boleto (id "pay_..." ou, para boleto importado da planilha, nº da fatura + vencimento)
    if (acao === 'boleto') {
      const { id, fatura, vencimento } = corpoReq as { id?: string; fatura?: string; vencimento?: string }
      let p: Obj | undefined
      if (id && !id.startsWith('fatura:')) p = await asaasGet(`/payments/${encodeURIComponent(id)}`)
      else if (fatura && vencimento) {
        const lista = await asaasTodos(`/payments?dueDate%5Bge%5D=${vencimento}&dueDate%5Ble%5D=${vencimento}`) as Obj[]
        p = lista.find(x => String(x.invoiceNumber) === String(fatura))
      }
      if (!p) return resposta({ erro: 'Boleto não encontrado no Asaas' }, 404)
      return resposta({ id: p.id, boleto: p.bankSlipUrl || null, fatura: p.invoiceUrl || null })
    }

    // Cancela (exclui) um boleto EM ABERTO no Asaas. Boleto pago não pode ser cancelado (só estornado, pelo painel do Asaas).
    if (acao === 'cancelar_boleto') {
      const { id, fatura, vencimento } = corpoReq as { id?: string; fatura?: string; vencimento?: string }
      let p: Obj | undefined
      if (id && !id.startsWith('fatura:')) p = await asaasGet(`/payments/${encodeURIComponent(id)}`)
      else if (fatura && vencimento) {
        const lista = await asaasTodos(`/payments?dueDate%5Bge%5D=${vencimento}&dueDate%5Ble%5D=${vencimento}`) as Obj[]
        p = lista.find(x => String(x.invoiceNumber) === String(fatura))
      }
      if (!p) return resposta({ erro: 'Boleto não encontrado no Asaas' }, 404)
      if (p.deleted) return resposta({ ok: true, id: p.id, jaCancelado: true })
      if (!['PENDING', 'OVERDUE'].includes(p.status)) return resposta({ erro: `Este boleto está com a situação "${p.status}" no Asaas e não pode ser cancelado (só boleto em aberto).` }, 400)
      const r = await asaasGet(`/payments/${encodeURIComponent(p.id)}`, 'DELETE')
      if (!r.deleted) return resposta({ erro: 'O Asaas não confirmou o cancelamento do boleto.' }, 502)
      return resposta({ ok: true, id: p.id, valor: p.value, vencimento: p.dueDate })
    }

    // Recalcular boleto VENCIDO: novo vencimento + valor original com multa e juros até a nova data (mesmo boleto no Asaas).
    // modo 'simular' só calcula; modo 'aplicar' altera no Asaas e grava o valor/vencimento originais (para a baixa automática).
    if (acao === 'recalcular_boleto') {
      const { id, fatura, vencimento, novoVencimento, valor, modo } = corpoReq as { id?: string; fatura?: string; vencimento?: string; novoVencimento: string; valor?: number; modo: 'simular' | 'aplicar' }
      const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' })
      if (!/^\d{4}-\d{2}-\d{2}$/.test(novoVencimento || '') || novoVencimento < hoje) return resposta({ erro: 'Informe um novo vencimento a partir de hoje.' }, 400)
      let p: Obj | undefined
      if (id && !id.startsWith('fatura:')) p = await asaasGet(`/payments/${encodeURIComponent(id)}`)
      else if (fatura && vencimento) {
        const lista = await asaasTodos(`/payments?dueDate%5Bge%5D=${vencimento}&dueDate%5Ble%5D=${vencimento}`) as Obj[]
        p = lista.find(x => String(x.invoiceNumber) === String(fatura))
      }
      if (!p) return resposta({ erro: 'Boleto não encontrado no Asaas' }, 404)
      if (p.deleted || !['PENDING', 'OVERDUE'].includes(p.status)) return resposta({ erro: `Este boleto está com a situação "${p.deleted ? 'excluído' : p.status}" e não pode ser recalculado.` }, 400)
      // valor e vencimento ORIGINAIS: os guardados no 1º recálculo (se houver), senão os atuais do boleto
      const salvo = (await banco(`asaas_cobrancas?payment_id=eq.${encodeURIComponent(p.id)}&select=recalculo_base,vencimento_original`) as Obj[])[0] || {}
      const base = Number(salvo.recalculo_base ?? p.value)
      const vencOrig = String(salvo.vencimento_original || p.originalDueDate || p.dueDate)
      const dias = Math.max(0, diasEntre(vencOrig, novoVencimento))
      // multa e juros configurados no boleto do Asaas; sem configuração, juros do Siscon (1,55% a.m.) sem multa
      const temConf = Number(p.fine?.value || 0) > 0 || Number(p.interest?.value || 0) > 0
      const multa = dias > 0 ? (p.fine?.type === 'FIXED' ? Number(p.fine.value || 0) : base * Number(p.fine?.value || 0) / 100) : 0
      const jurosPct = temConf ? Number(p.interest?.value || 0) : 1.55
      const juros = base * jurosPct / 100 / 30 * dias
      const calculo = { base: r2(base), vencimentoOriginal: vencOrig, dias, multaPct: p.fine?.type === 'FIXED' ? null : Number(p.fine?.value || 0), jurosPct,
        multa: r2(multa), juros: r2(juros), valor: r2(base + multa + juros), fonte: temConf ? 'asaas' : 'siscon', valorAtual: Number(p.value), cliente: p.customer }
      if (modo !== 'aplicar') return resposta(calculo)

      const novoValor = r2(Number(valor ?? calculo.valor))
      if (!(novoValor > 0)) return resposta({ erro: 'Valor inválido.' }, 400)
      const nota = `Atualizado em ${hoje.split('-').reverse().join('/')}: valor original R$ ${base.toFixed(2).replace('.', ',')}` +
        (novoValor > base ? ` + multa/juros R$ ${(novoValor - base).toFixed(2).replace('.', ',')}` : '') + ` (venc. original ${vencOrig.split('-').reverse().join('/')})`
      const descricao = [String(p.description || '').replace(/\n?Atualizado em .*$/s, '').trim(), nota].filter(Boolean).join('\n').slice(0, 500)
      await asaasGet(`/payments/${encodeURIComponent(p.id)}`, 'POST', { billingType: p.billingType, dueDate: novoVencimento, value: novoValor, description: descricao })
      const novo = await asaasGet(`/payments/${encodeURIComponent(p.id)}`)
      // guarda o original (boleto importado da planilha ainda com id "fatura:" passa a usar o id real)
      if (p.invoiceNumber) await banco(`asaas_cobrancas?payment_id=eq.${encodeURIComponent('fatura:' + p.invoiceNumber)}`, 'PATCH', { payment_id: p.id }).catch(() => null)
      await banco('asaas_cobrancas?on_conflict=payment_id', 'POST', {
        payment_id: p.id, customer_id: p.customer, valor: novo.value, vencimento: novo.dueDate, status: novo.status, fatura: p.invoiceNumber || null,
        descricao: novo.description, forma: novo.billingType, recalculo_base: base, vencimento_original: vencOrig, recalculado_em: new Date().toISOString(),
      }, { Prefer: 'resolution=merge-duplicates' })
      return resposta({ ...calculo, valor: novo.value, vencimento: novo.dueDate, boleto: novo.bankSlipUrl || null, fatura: novo.invoiceUrl || null })
    }

    // Avisos de "cobrança vencida" que o Asaas envia ao cliente: a API não traz o histórico de envios,
    // só a configuração por cliente (ligado, canais e dias após o vencimento) — o Siscon deduz se já saiu.
    if (acao === 'notificacoes') {
      const { clientes } = corpoReq as { clientes: string[] }
      const ids = [...new Set((clientes || []).filter(x => /^cus_/.test(x)))].slice(0, 100)
      const res: Obj[] = []
      const fila = [...ids]
      await Promise.all(Array.from({ length: 5 }, async () => {
        for (let id = fila.shift(); id; id = fila.shift()) {
          try {
            const [c, n] = await Promise.all([asaasGet(`/customers/${encodeURIComponent(id)}`), asaasGet(`/customers/${encodeURIComponent(id)}/notifications`)])
            const vencido = ((n.data || []) as Obj[]).filter(x => x.event === 'PAYMENT_OVERDUE' && x.enabled && !x.deleted).map(x => ({
              dias: Number(x.scheduleOffset || 0),
              canais: [x.emailEnabledForCustomer && 'e-mail', x.smsEnabledForCustomer && 'SMS', x.whatsappEnabledForCustomer && 'WhatsApp', x.phoneCallEnabledForCustomer && 'ligação'].filter(Boolean),
            })).filter(x => x.canais.length)
            res.push({ cliente: id, desativadas: !!c.notificationDisabled, vencido })
          } catch (e) { res.push({ cliente: id, erro: (e as Error).message }) }
        }
      }))
      return resposta({ clientes: res })
    }

    // Lote do mês por GRUPO de clientes do Asaas (ex.: Impressos, Acessórias): boletos pendentes com vencimento no mês
    if (acao === 'lote') {
      const { grupo, mes } = corpoReq as { grupo: string; mes: string }   // mes = 'AAAA-MM'
      if (!grupo || !/^\d{4}-\d{2}$/.test(mes || '')) return resposta({ erro: 'Informe o grupo e o mês' }, 400)
      const [a, m] = mes.split('-').map(Number)
      const ultimo = new Date(a, m, 0).getDate()
      const [clientes, boletos] = await Promise.all([
        asaasTodos(`/customers?groupName=${encodeURIComponent(grupo)}`),
        asaasTodos(`/payments?status=PENDING&dueDate%5Bge%5D=${mes}-01&dueDate%5Ble%5D=${mes}-${String(ultimo).padStart(2, '0')}`),
      ])
      const doGrupo = new Map((clientes as Obj[]).map(c => [c.id, c]))
      return resposta({
        clientesNoGrupo: doGrupo.size,
        boletos: (boletos as Obj[]).filter(p => doGrupo.has(p.customer) && p.bankSlipUrl).map(p => {
          const c = doGrupo.get(p.customer)!
          return { id: p.id, cliente_asaas: p.customer, nome: c.name || '', cpfCnpj: (c.cpfCnpj || '').replace(/\D/g, ''), valor: Number(p.value), vencimento: p.dueDate, boleto: p.bankSlipUrl }
        }),
      })
    }

    // Dados para o Siscon MONTAR o boleto (sem baixar o PDF do site do Asaas, que bloqueia o IP com muitos downloads):
    // linha digitável, código de barras, nosso número e Pix — tudo pela API, que usa o IP já liberado
    if (acao === 'dados_boleto') {
      const { id } = corpoReq as { id: string }
      if (!/^pay_\w+$/.test(id || '')) return resposta({ erro: 'Boleto inválido' }, 400)
      const [p, idf, pix] = await Promise.all([
        asaasGet(`/payments/${id}`),
        asaasGet(`/payments/${id}/identificationField`),
        asaasGet(`/payments/${id}/pixQrCode`).catch(() => null),   // cobrança sem Pix: boleto sai sem o QR (igual ao Asaas)
      ])
      return resposta({
        id: p.id, valor: Number(p.value), vencimento: p.dueDate, descricao: p.description || '', fatura: p.invoiceNumber || null, status: p.status,
        faturaUrl: p.invoiceUrl || '', multa: p.fine || null, juros: p.interest || null, desconto: p.discount || null,
        nossoNumero: idf.nossoNumero || '', linha: idf.identificationField || '', barras: idf.barCode || '',
        pixImagem: pix?.encodedImage ? `data:image/png;base64,${pix.encodedImage}` : null,
      })
    }

    // Dados do beneficiário impressos no boleto (endereço, contato, agência/conta) — uma consulta por lote
    if (acao === 'dados_conta') {
      const [ci, ac] = await Promise.all([
        asaasGet('/myAccount/commercialInfo').catch(() => null),
        asaasGet('/myAccount/accountNumber').catch(() => null),
      ])
      const cidade = ci?.city && typeof ci.city === 'object' ? ci.city : null
      return resposta({
        nome: ci?.companyName || ci?.name || '', cnpj: ci?.cpfCnpj || '',
        endereco: ci ? [ci.address, ci.addressNumber].filter(Boolean).join(', ') + (ci.province ? `, ${ci.province}` : '') : '',
        cidade: cidade?.name || (typeof ci?.city === 'string' ? ci.city : '') || '', uf: cidade?.state || ci?.state || '',
        cep: ci?.postalCode || '', telefone: ci?.mobilePhone || ci?.phone || '', email: ci?.email || '',
        agencia: ac?.agency || '', conta: ac ? `${ac.account}${ac.accountDigit ? '-' + ac.accountDigit : ''}` : '',
      })
    }

    // Baixa o PDF de um boleto (só endereços do Asaas) e devolve em base64 — o navegador não pode baixar direto (CORS)
    if (acao === 'pdf') {
      const { url } = corpoReq as { url: string }
      let u: URL
      try { u = new URL(url) } catch { return resposta({ erro: 'Endereço inválido' }, 400) }
      if (u.protocol !== 'https:' || !(u.hostname === 'asaas.com' || u.hostname.endsWith('.asaas.com'))) return resposta({ erro: 'Só boletos do Asaas' }, 400)
      // O site do Asaas recusa (403) downloads vindos do Supabase: com a ponte de IP fixo, o PDF passa por ela (rota /www/)
      const viaPonte = PONTE && u.hostname === 'www.asaas.com'
      let r = await fetch(viaPonte ? `${new URL(ASAAS).origin}/www${u.pathname}${u.search}` : u.toString(),
        { headers: { 'User-Agent': 'Siscon-Orgacon', ...(viaPonte ? { 'X-Ponte-Token': PONTE } : {}) } })
      if (!r.ok && viaPonte) r = await fetch(u.toString(), { headers: { 'User-Agent': 'Siscon-Orgacon' } })   // ponte antiga, sem a rota /www/
      if (!r.ok) return resposta({ erro: `Asaas respondeu ${r.status} ao baixar o boleto${r.status === 403 && PONTE ? ' (atualize a ponte de IP fixo com a rota /www/)' : ''}` }, 502)
      const bytes = new Uint8Array(await r.arrayBuffer())
      if (String.fromCharCode(...bytes.subarray(0, 4)) !== '%PDF') return resposta({ erro: 'O Asaas não devolveu um PDF para este boleto' }, 502)
      let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return resposta({ base64: btoa(bin), tipo: r.headers.get('content-type') || '' })
    }

    // Grupos de clientes do Asaas (Impressos, Acessórias, WhatsApp...): quem está em cada um, para mostrar no Siscon
    if (acao === 'grupos') {
      const { nomes } = corpoReq as { nomes: string[] }
      const listas = await Promise.all((nomes || []).map(g => asaasTodos(`/customers?groupName=${encodeURIComponent(g)}`)))
      return resposta({
        clientes: listas.flatMap((l, i) => (l as Obj[]).map(c => ({ cliente_asaas: c.id, cpfCnpj: (c.cpfCnpj || '').replace(/\D/g, ''), grupo: nomes[i] }))),
      })
    }

    // Altera boletos PENDENTES (confere a situação no Asaas antes de alterar) — lista aprovada no Siscon
    if (acao === 'aplicar_boletos') {
      const { ajustes } = corpoReq as { ajustes: { id: string; valor: number; descricao: string }[] }
      const resultado = []
      for (const a of ajustes || []) {
        try {
          const p = await asaasGet(`/payments/${encodeURIComponent(a.id)}`)
          if (p.deleted || p.status !== 'PENDING') { resultado.push({ id: a.id, ok: false, msg: `boleto não está mais pendente (${p.deleted ? 'removido' : p.status})` }); continue }
          await asaasGet(`/payments/${encodeURIComponent(a.id)}`, 'POST', { billingType: p.billingType, dueDate: p.dueDate, value: a.valor, description: a.descricao })
          resultado.push({ id: a.id, ok: true, msg: 'alterado' })
        } catch (e) { resultado.push({ id: a.id, ok: false, msg: (e as Error).message }) }
      }
      return resposta({ resultado })
    }

    // Valor da assinatura (vale para os próximos boletos; os já criados são ajustados pela lista de boletos)
    if (acao === 'aplicar_assinaturas') {
      const { ajustes } = corpoReq as { ajustes: { id: string; valor: number }[] }
      const resultado = []
      for (const a of ajustes || []) {
        try {
          await asaasGet(`/subscriptions/${encodeURIComponent(a.id)}`, 'POST', { value: a.valor, updatePendingPayments: false })
          resultado.push({ id: a.id, ok: true, msg: 'alterada' })
        } catch (e) { resultado.push({ id: a.id, ok: false, msg: (e as Error).message }) }
      }
      return resposta({ resultado })
    }

    return resposta({ erro: 'Ação inválida' }, 400)
  } catch (e) {
    return resposta({ erro: (e as Error).message }, 500)
  }
})
