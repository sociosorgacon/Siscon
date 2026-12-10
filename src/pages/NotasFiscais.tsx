import { useEffect, useMemo, useState } from 'react'
import { supabase, ok, todos, type Cliente, type NotaFiscal } from '../lib/supabase'
import { useApp, useDados } from '../lib/app'
import { moeda, data as dataBr, doc, normaliza, cepFmt, ultimasCompetencias, compParaIso } from '../lib/format'
import { baixarExcel } from '../lib/excel'
import { Avatar, Botao, Busca, Cabecalho, Cartao, Carregando, Modal, Pilulas, Resumo, Vazio, useAviso } from '../components/ui'
import { Icone } from '../components/icones'

// Notas Fiscais (NFS-e da Orgacon). O Siscon guarda as notas; quem emite é o emissor NFS-e do computador do escritório
// (certificado A1 fica só lá). Fluxo: rascunho → "Finalizar e emitir" → a_emitir → emitindo → emitida | erro.

type Edicao = { data: string; valor: string; ref: string }
type Linha = { chave: string; cliente: Cliente | null; nota: NotaFiscal | null }

const SITUACAO: Record<NotaFiscal['status'], [string, string]> = {
  rascunho: ['Rascunho', 'bg-slate-100 text-slate-600'],
  a_emitir: ['Aguardando emissão', 'bg-amber-100 text-amber-800'],
  emitindo: ['Emitindo…', 'bg-blue-100 text-blue-800'],
  emitida: ['Emitida', 'bg-emerald-100 text-emerald-800'],
  erro: ['Erro', 'bg-red-100 text-red-700'],
  cancelada: ['Cancelada', 'bg-slate-200 text-slate-500 line-through'],
}
const editavel = (n: NotaFiscal | null) => !n || n.status === 'rascunho' || n.status === 'erro'
const so = (s: string | null | undefined) => (s || '').replace(/\D/g, '')
const numero = (s: string) => Number(s.replace(/\./g, '').replace(',', '.'))
const valorTxt = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** 'MM/AAAA' -> último dia do mês (ISO) */
function ultimoDia(mes: string) {
  const [m, a] = mes.split('/').map(Number)
  return `${a}-${String(m).padStart(2, '0')}-${String(new Date(a, m, 0).getDate()).padStart(2, '0')}`
}
/** 'MM/AAAA' -> mês anterior 'MM/AAAA' */
function mesAnterior(mes: string) {
  const [m, a] = mes.split('/').map(Number)
  return m === 1 ? `12/${a - 1}` : `${String(m - 1).padStart(2, '0')}/${a}`
}

export default function NotasFiscais() {
  const { config, sessao } = useApp()
  const avisar = useAviso()
  const meses = useMemo(() => ultimasCompetencias(config.competencia_atual || '01/2026', 24), [config.competencia_atual])
  const [mes, setMes] = useState(config.competencia_atual || meses[0])
  useEffect(() => { if (!mes && config.competencia_atual) setMes(config.competencia_atual) }, [config.competencia_atual, mes])
  const ini = mes ? compParaIso(mes) : '', fim = mes ? ultimoDia(mes) : ''

  const { dados: clientes } = useDados(() => todos<Cliente>((a, b) => supabase.from('clientes').select('*').order('razao_social').range(a, b)))
  const { dados: notas, recarregar } = useDados(() => !ini ? Promise.resolve([] as NotaFiscal[]) :
    todos<NotaFiscal>((a, b) => supabase.from('notas_fiscais').select('*').gte('data', ini).lte('data', fim).order('created_at').range(a, b)), [ini, fim])

  // Enquanto houver nota aguardando o emissor, atualiza a cada 10 s
  const aguardando = (notas || []).some(n => n.status === 'a_emitir' || n.status === 'emitindo')
  useEffect(() => { if (!aguardando) return; const t = setInterval(recarregar, 10000); return () => clearInterval(t) }, [aguardando, recarregar])

  const [dataPadrao, setDataPadrao] = useState('')
  const [refPadrao, setRefPadrao] = useState('')
  useEffect(() => { if (mes) { setDataPadrao(ultimoDia(mes)); setRefPadrao(mesAnterior(mes)) } }, [mes])

  const [ed, setEd] = useState<Record<string, Edicao>>({})
  useEffect(() => setEd({}), [ini])
  const [busca, setBusca] = useState('')
  const [filtro, setFiltro] = useState<'' | 'preencher' | 'rascunho' | 'enviadas' | 'emitida' | 'erro'>('')
  const [salvando, setSalvando] = useState<string | null>(null)
  const [finalizar, setFinalizar] = useState(false)

  // Outra nota para a mesma empresa no mês: linha em branco só na tela até informar o valor
  const [extras, setExtras] = useState<{ chave: string; clienteId: string }[]>([])
  useEffect(() => setExtras([]), [ini])
  const outraNota = (c: Cliente) => setExtras(e => [...e, { chave: `n:${c.id}:${Date.now()}`, clienteId: c.id }])

  // Uma linha por nota do mês + uma linha vazia para cada cliente ativo sem nota no mês
  const linhas = useMemo<Linha[]>(() => {
    if (!clientes || !notas) return []
    const porId = new Map(clientes.map(c => [c.id, c]))
    const comNota = new Set(notas.map(n => n.cliente_id))
    const l: Linha[] = notas.map(n => ({ chave: n.id, cliente: (n.cliente_id && porId.get(n.cliente_id)) || null, nota: n }))
    for (const c of clientes) if (c.status === 'Ativo' && !comNota.has(c.id)) l.push({ chave: 'c:' + c.id, cliente: c, nota: null })
    for (const e of extras) { const c = porId.get(e.clienteId); if (c) l.push({ chave: e.chave, cliente: c, nota: null }) }
    const nome = (x: Linha) => x.nota?.cliente_nome || x.cliente?.razao_social || ''
    return l.sort((a, b) => nome(a).localeCompare(nome(b), 'pt-BR'))
  }, [clientes, notas, extras])

  const valores = (x: Linha): Edicao => ed[x.chave] || { data: x.nota?.data || '', valor: x.nota ? valorTxt(x.nota.valor) : '', ref: x.nota?.ref || '' }
  const mudar = (x: Linha, campo: keyof Edicao, v: string) => setEd(e => {
    const atual = { ...valores(x), [campo]: v }
    if (campo === 'valor' && v && !x.nota) { atual.data ||= dataPadrao; atual.ref ||= refPadrao }   // linha nova: completa com o padrão
    return { ...e, [x.chave]: atual }
  })

  async function salvar(x: Linha) {
    const e = ed[x.chave]
    if (!e || !editavel(x.nota)) return
    const v = numero(e.valor)
    setSalvando(x.chave)
    try {
      if (!e.valor.trim() || !v) {
        if (x.nota) ok(await supabase.from('notas_fiscais').delete().eq('id', x.nota.id))   // apagou o valor = tira a nota do mês
      } else {
        if (!(v > 0)) throw new Error('Valor inválido.')
        if (!e.data) throw new Error('Informe a data.')
        const reg = { data: e.data, valor: Math.round(v * 100) / 100, ref: e.ref.trim() || null }
        if (x.nota) ok(await supabase.from('notas_fiscais').update(reg).eq('id', x.nota.id))
        else {
          const c = x.cliente!
          ok(await supabase.from('notas_fiscais').insert({ ...reg, cliente_id: c.id, cliente_nome: c.razao_social, cnpj: so(c.cnpj), cep: so(c.cep) || null }))
        }
      }
      setEd(s => { const n = { ...s }; delete n[x.chave]; return n })
      setExtras(l => l.filter(e => e.chave !== x.chave))
      await recarregar()
    } catch (err) { avisar((err as Error).message, 'erro') } finally { setSalvando(null) }
  }

  async function cancelarEnvio(n: NotaFiscal) {
    try {
      const r = ok(await supabase.from('notas_fiscais').update({ status: 'rascunho', enviado_em: null, enviado_por: null }).eq('id', n.id).eq('status', 'a_emitir').select('id'))
      avisar(r.length ? 'Envio cancelado: a nota voltou para rascunho.' : 'O emissor já pegou esta nota: não dá mais para cancelar o envio.', r.length ? 'ok' : 'erro')
      recarregar()
    } catch (e) { avisar((e as Error).message, 'erro') }
  }

  async function excluir(n: NotaFiscal) {
    if (!confirm(`Excluir a nota de ${n.cliente_nome} (${moeda(n.valor)})?`)) return
    try { ok(await supabase.from('notas_fiscais').delete().eq('id', n.id)); recarregar() } catch (e) { avisar((e as Error).message, 'erro') }
  }

  async function repetirMesAnterior() {
    if (!clientes || !notas) return
    const ant = mesAnterior(mes)
    const anteriores = await todos<NotaFiscal>((a, b) => supabase.from('notas_fiscais').select('*').gte('data', compParaIso(ant)).lte('data', ultimoDia(ant)).neq('status', 'cancelada').range(a, b))
    const ja = new Set(notas.map(n => n.cliente_id))
    const ativos = new Map(clientes.filter(c => c.status === 'Ativo').map(c => [c.id, c]))
    const novas = anteriores.filter(n => n.cliente_id && ativos.has(n.cliente_id) && !ja.has(n.cliente_id))
    if (!novas.length) return avisar(`Nada a copiar: ${anteriores.length ? 'todos os clientes de ' + ant + ' já têm nota neste mês.' : 'não há notas em ' + ant + '.'}`, 'erro')
    if (!confirm(`Criar ${novas.length} rascunho(s) com os valores de ${ant} (data ${dataBr(dataPadrao)}, ref. ${refPadrao})? Confira e ajuste antes de emitir.`)) return
    try {
      ok(await supabase.from('notas_fiscais').insert(novas.map(n => {
        const c = ativos.get(n.cliente_id!)!
        return { cliente_id: c.id, cliente_nome: c.razao_social, cnpj: so(c.cnpj), cep: so(c.cep) || null, data: dataPadrao, valor: n.valor, ref: refPadrao }
      })))
      avisar(`${novas.length} rascunho(s) criados.`); recarregar()
    } catch (e) { avisar((e as Error).message, 'erro') }
  }

  const lista = linhas.filter(x => {
    const s = x.nota?.status
    if (filtro === 'preencher' && x.nota) return false
    if (filtro === 'rascunho' && s !== 'rascunho') return false
    if (filtro === 'enviadas' && s !== 'a_emitir' && s !== 'emitindo') return false
    if (filtro === 'emitida' && s !== 'emitida') return false
    if (filtro === 'erro' && s !== 'erro') return false
    return !busca || normaliza(`${x.nota?.cliente_nome || x.cliente?.razao_social} ${x.nota?.cnpj || x.cliente?.cnpj} ${x.nota?.numero_nfse || ''}`).includes(normaliza(busca))
  })
  const ns = notas || []
  const conta = (f: (n: NotaFiscal) => boolean) => ns.filter(f)
  const soma = (l: NotaFiscal[]) => l.reduce((t, n) => t + Number(n.valor), 0)
  const validas = conta(n => n.status !== 'cancelada'), emitidas = conta(n => n.status === 'emitida')
  const prontas = conta(n => n.status === 'rascunho' || n.status === 'erro')
  const pendentesEdicao = Object.keys(ed).length

  function exportar() {
    baixarExcel(`Notas Fiscais ${mes.replace('/', '-')}`, [{
      nome: 'Notas', titulo: `Notas Fiscais (NFS-e) — ${mes}`,
      colunas: [{ titulo: 'Empresa', chave: 'nome', largura: 40 }, { titulo: 'CNPJ/CPF', chave: 'cnpj', largura: 20 }, { titulo: 'CEP', chave: 'cep', largura: 11 },
        { titulo: 'Data', chave: 'data', tipo: 'data', largura: 12 }, { titulo: 'Valor', chave: 'valor', tipo: 'moeda', largura: 14 }, { titulo: 'Ref.', chave: 'ref', largura: 10 },
        { titulo: 'Situação', chave: 'sit', largura: 20 }, { titulo: 'NFS-e', chave: 'numero', largura: 10 }, { titulo: 'Erro', chave: 'erro', largura: 50 }],
      linhas: ns.map(n => ({ nome: n.cliente_nome, cnpj: doc(n.cnpj), cep: cepFmt(n.cep), data: n.data, valor: Number(n.valor), ref: n.ref || '', sit: SITUACAO[n.status][0], numero: n.numero_nfse || '', erro: n.erro || '' })),
      total: ['valor'],
    }])
  }

  return (
    <>
      <Cabecalho icone="nota" titulo="Notas Fiscais" subtitulo="NFS-e da Orgacon: preencha data, valor e ref. e clique em Finalizar e emitir. Quem emite é o emissor do computador do escritório."
        acoes={<>
          <select className="campo !h-9 w-36" value={mes} onChange={e => setMes(e.target.value)} title="Mês pela data de competência da NFS-e">
            {meses.map(m => <option key={m} value={m}>{m}</option>)}
          </select>
          <Botao variante="secundario" onClick={exportar} disabled={!ns.length}>Excel</Botao>
          <Botao onClick={() => pendentesEdicao ? avisar('Há valores digitados ainda não salvos: clique fora do campo antes.', 'erro') : setFinalizar(true)} disabled={!prontas.length}>
            Finalizar e emitir{prontas.length ? ` (${prontas.length})` : ''}</Botao></>} />
      {notas && <Resumo itens={[
        { rotulo: 'Notas no mês', valor: validas.length, detalhe: moeda(soma(validas)), tom: 'azul' },
        { rotulo: 'Emitidas', valor: emitidas.length, detalhe: moeda(soma(emitidas)), tom: 'verde' },
        { rotulo: 'A finalizar', valor: prontas.length, detalhe: moeda(soma(prontas)), tom: 'cinza' },
        { rotulo: 'Aguardando o emissor', valor: conta(n => n.status === 'a_emitir' || n.status === 'emitindo').length, detalhe: conta(n => n.status === 'erro').length ? `${conta(n => n.status === 'erro').length} com erro` : 'atualiza sozinho', tom: conta(n => n.status === 'erro').length ? 'vermelho' : 'laranja' },
      ]} />}
      <Cartao>
        <div className="filtros">
          <Pilulas atual={filtro} mudar={setFiltro} opcoes={[
            ['', 'Todas', linhas.length], ['preencher', 'A preencher', linhas.filter(x => !x.nota).length], ['rascunho', 'Rascunho', conta(n => n.status === 'rascunho').length],
            ['enviadas', 'Aguardando', conta(n => n.status === 'a_emitir' || n.status === 'emitindo').length], ['emitida', 'Emitidas', emitidas.length], ['erro', 'Erro', conta(n => n.status === 'erro').length],
          ] as const} />
          <Busca valor={busca} mudar={setBusca} placeholder="Buscar empresa, CNPJ ou nº" className="ml-auto max-w-xs" />
        </div>
        <div className="flex flex-wrap items-end gap-3 border-b border-slate-100 px-4 py-3 text-sm">
          <span className="text-xs text-slate-500">Padrão para as linhas novas:</span>
          <label className="text-xs text-slate-500">Data <input type="date" className="campo !h-8 w-40" value={dataPadrao} onChange={e => setDataPadrao(e.target.value)} /></label>
          <label className="text-xs text-slate-500">Ref. <input className="campo !h-8 w-24" value={refPadrao} onChange={e => setRefPadrao(e.target.value)} /></label>
          <Botao variante="secundario" className="ml-auto !h-8" onClick={repetirMesAnterior}>Repetir valores de {mes ? mesAnterior(mes) : ''}</Botao>
        </div>
        {!notas || !clientes ? <Carregando /> : lista.length === 0 ? <Vazio /> :
          <div className="overflow-x-auto">
            <table className="tabela compacta">
              <thead><tr><th>Empresa</th><th>CEP</th><th>Data</th><th className="text-right">Valor</th><th>Ref.</th><th>Situação</th><th /></tr></thead>
              <tbody>{lista.map(x => {
                const n = x.nota, v = valores(x), pode = editavel(n), nome = n?.cliente_nome || x.cliente?.razao_social || ''
                const cnpj = n?.cnpj || so(x.cliente?.cnpj), cep = n?.cep || so(x.cliente?.cep)
                const semCep = cnpj.length === 14 && !cep
                const foraDoMes = v.data && (v.data < ini || v.data > fim)
                return (
                  <tr key={x.chave} className={salvando === x.chave ? 'opacity-60' : ''}>
                    <td className="max-w-[20rem]" title={nome}><span className="flex items-center gap-2.5"><Avatar nome={nome} />
                      <span className="min-w-0"><span className="block truncate font-medium text-slate-800">{nome}</span><span className="block text-[11px] text-slate-400">{doc(cnpj)}</span></span></span></td>
                    <td className={`num text-xs ${semCep ? 'text-red-600' : 'text-slate-500'}`} title={semCep ? 'CNPJ sem CEP: preencha no cadastro do cliente' : ''}>{cep ? cepFmt(cep) : semCep ? 'sem CEP' : '—'}</td>
                    <td><input type="date" disabled={!pode} className={`campo !h-8 w-36 ${foraDoMes ? '!border-amber-400 !bg-amber-50' : ''}`} title={foraDoMes ? 'Data fora do mês selecionado' : ''}
                      value={v.data} onChange={e => mudar(x, 'data', e.target.value)} onBlur={() => salvar(x)} /></td>
                    <td><input inputMode="decimal" disabled={!pode} className="campo num !h-8 w-28 text-right" placeholder="0,00"
                      value={v.valor} onChange={e => mudar(x, 'valor', e.target.value.replace(/[^\d.,]/g, ''))} onBlur={() => salvar(x)} /></td>
                    <td><input disabled={!pode} className="campo !h-8 w-24" value={v.ref} onChange={e => mudar(x, 'ref', e.target.value)} onBlur={() => salvar(x)} /></td>
                    <td className="text-xs">{n ? <span className="flex flex-col gap-0.5">
                      <span className={`inline-flex w-fit rounded-full px-2 py-0.5 font-medium ${SITUACAO[n.status][1]}`}>{SITUACAO[n.status][0]}{n.status === 'emitida' && n.numero_nfse ? ` nº ${n.numero_nfse}` : ''}</span>
                      {n.status === 'erro' && n.erro && <span className="max-w-[22rem] truncate text-red-600" title={n.erro}>{n.erro}</span>}
                    </span> : <span className="text-slate-400">a preencher</span>}</td>
                    <td className="pr-4 text-right text-xs">
                      {n?.status === 'a_emitir' && <button className="text-amber-700 hover:underline" onClick={() => cancelarEnvio(n)}>Cancelar envio</button>}
                      {n && pode && <button className="ml-2 text-slate-400 hover:text-red-600" title="Excluir" onClick={() => excluir(n)}><Icone nome="fechar" className="h-3.5 w-3.5" /></button>}
                      {x.cliente && n && <button className="ml-2 text-slate-400 hover:text-blue-700" title="Outra nota para esta empresa no mês" onClick={() => outraNota(x.cliente!)}><Icone nome="mais" className="h-3.5 w-3.5" /></button>}
                    </td>
                  </tr>)
              })}</tbody>
            </table>
          </div>}
      </Cartao>
      {finalizar && <Finalizar notas={prontas} ini={ini} fim={fim} mes={mes} email={sessao?.user.email || ''} fechar={() => setFinalizar(false)}
        enviado={q => { setFinalizar(false); avisar(`${q} nota(s) enviadas ao emissor. A situação atualiza sozinha nesta tela.`); recarregar() }} />}
    </>
  )
}

function Finalizar({ notas, ini, fim, mes, email, fechar, enviado }: { notas: NotaFiscal[]; ini: string; fim: string; mes: string; email: string; fechar: () => void; enviado: (q: number) => void }) {
  const avisar = useAviso()
  const [pTrib, setPTrib] = useState('')
  const [confirmo, setConfirmo] = useState(false)
  const [enviando, setEnviando] = useState(false)
  useEffect(() => {   // sugere o último % usado
    supabase.from('notas_fiscais').select('p_trib_sn').not('p_trib_sn', 'is', null).order('enviado_em', { ascending: false }).limit(1)
      .then(r => { const v = r.data?.[0]?.p_trib_sn; if (v != null) setPTrib(String(v).replace('.', ',')) })
  }, [])
  const total = notas.reduce((t, n) => t + Number(n.valor), 0)
  const datas = [...new Set(notas.map(n => n.data))].sort()
  const avisos: string[] = []
  const fora = notas.filter(n => n.data < ini || n.data > fim)
  if (fora.length) avisos.push(`${fora.length} nota(s) com data fora de ${mes}: ${fora.map(n => n.cliente_nome).join(', ')}`)
  if (datas.length > 1) avisos.push(`Datas de competência diferentes no lote: ${datas.map(d => `${dataBr(d)} (${notas.filter(n => n.data === d).length})`).join(' · ')}`)
  const semCep = notas.filter(n => n.cnpj.length === 14 && !n.cep)
  if (semCep.length) avisos.push(`${semCep.length} CNPJ sem CEP (o emissor busca no Cadastro Nacional ou pergunta): ${semCep.map(n => n.cliente_nome).join(', ')}`)
  const semRef = notas.filter(n => !n.ref)
  if (semRef.length) avisos.push(`${semRef.length} sem Ref.: ${semRef.map(n => n.cliente_nome).join(', ')}`)
  const p = Number(pTrib.replace(',', '.'))

  async function enviar() {
    if (!(p > 0 && p < 100)) return avisar('Informe o % de tributos do Simples (ex.: 5,91).', 'erro')
    setEnviando(true)
    try {
      const r = ok(await supabase.from('notas_fiscais').update({ status: 'a_emitir', p_trib_sn: p, enviado_em: new Date().toISOString(), enviado_por: email, erro: null })
        .in('id', notas.map(n => n.id)).in('status', ['rascunho', 'erro']).select('id'))
      enviado(r.length)
    } catch (e) { avisar((e as Error).message, 'erro'); setEnviando(false) }
  }

  return (
    <Modal titulo="Finalizar e emitir" aberto fechar={fechar} largura="max-w-xl">
      <div className="space-y-4 text-sm">
        <div className="rounded-md bg-marca-50 p-3">
          <p><b>{notas.length}</b> nota(s) · total <b className="num">{moeda(total)}</b></p>
          <p className="mt-1 text-xs text-slate-600">As notas vão para a fila do emissor NFS-e do computador do escritório, que emite em <b>produção</b> e devolve o número. O computador precisa estar ligado com o emissor aberto.</p>
        </div>
        {avisos.length > 0 && <ul className="space-y-1.5 rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          {avisos.map(a => <li key={a} className="flex gap-1.5"><Icone nome="alerta" className="mt-0.5 h-3.5 w-3.5 shrink-0" />{a}</li>)}</ul>}
        <label className="block"><span className="rotulo">% de tributos do Simples Nacional (pTotTribSN)</span>
          <input className="campo w-32" inputMode="decimal" value={pTrib} onChange={e => setPTrib(e.target.value)} placeholder="5,91" /></label>
        <label className="flex items-start gap-2"><input type="checkbox" className="mt-0.5" checked={confirmo} onChange={e => setConfirmo(e.target.checked)} />
          <span>Conferi os valores e autorizo a emissão em produção de {notas.length} nota(s), total {moeda(total)}.</span></label>
        <div className="flex justify-end gap-2">
          <Botao variante="secundario" onClick={fechar}>Voltar</Botao>
          <Botao onClick={enviar} disabled={!confirmo || enviando}>{enviando ? 'Enviando…' : 'Finalizar e emitir'}</Botao>
        </div>
      </div>
    </Modal>
  )
}
