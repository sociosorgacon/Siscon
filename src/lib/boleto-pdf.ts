import type { jsPDF } from 'jspdf'
import { carregarLogo } from './pdf-base'
import { moeda } from './format'

/**
 * Boleto montado pelo Siscon com os dados da API do Asaas (linha digitável e código de barras) —
 * sem baixar o PDF do site do Asaas, que bloqueia o IP da ponte quando recebe muitos downloads seguidos.
 * O boleto é o MESMO registrado no Asaas: o Siscon só desenha a impressão (ficha de compensação padrão).
 * Antes de desenhar, confere os dígitos verificadores e o valor: se algo não bater, o boleto NÃO é gerado.
 */
export type DadosBoleto = {
  id: string; valor: number; vencimento: string; descricao: string; fatura: string | null; nossoNumero: string
  linha: string; barras: string
  faturaUrl?: string; pixImagem?: string | null; multa?: Encargo | null; juros?: Encargo | null; desconto?: (Encargo & { dueDateLimitDays?: number }) | null
  pagador: string; pagadorDoc: string
}
type Encargo = { value: number; type?: 'FIXED' | 'PERCENTAGE' | string }
/** Beneficiário como sai no boleto do Asaas (dados da conta Asaas; o que faltar vem do cadastro do escritório) */
export type Beneficiario = { nome: string; cnpj: string; endereco: string; cidade: string; uf: string; cep: string; telefone: string; email: string; agencia: string; conta: string }

const so = (s: string) => (s || '').replace(/\D/g, '')

/** Módulo 10 (campos da linha digitável) */
function mod10(n: string) {
  let soma = 0, peso = 2
  for (let i = n.length - 1; i >= 0; i--) {
    const p = Number(n[i]) * peso
    soma += p > 9 ? Math.floor(p / 10) + (p % 10) : p
    peso = peso === 2 ? 1 : 2
  }
  return (10 - (soma % 10)) % 10
}
/** Módulo 11 (dígito geral do código de barras, pesos 2 a 9) */
function mod11Barras(n43: string) {
  let soma = 0, peso = 2
  for (let i = n43.length - 1; i >= 0; i--) { soma += Number(n43[i]) * peso; peso = peso === 9 ? 2 : peso + 1 }
  const dv = 11 - (soma % 11)
  return dv === 0 || dv === 10 || dv === 11 ? 1 : dv
}
/** Linha digitável (47 dígitos) a partir do código de barras (44 dígitos) */
export function linhaDoCodigo(b: string) {
  const livre = b.slice(19)
  const c1 = b.slice(0, 4) + livre.slice(0, 5), c2 = livre.slice(5, 15), c3 = livre.slice(15, 25)
  return c1 + mod10(c1) + c2 + mod10(c2) + c3 + mod10(c3) + b[4] + b.slice(5, 19)
}
/** Linha formatada: 00000.00000 00000.000000 00000.000000 0 00000000000000 */
export const formatarLinha = (l: string) =>
  `${l.slice(0, 5)}.${l.slice(5, 10)} ${l.slice(10, 15)}.${l.slice(15, 21)} ${l.slice(21, 26)}.${l.slice(26, 32)} ${l[32]} ${l.slice(33)}`

/** Confere o boleto antes de imprimir; devolve a lista de problemas (vazia = ok) */
export function conferirBoleto(d: DadosBoleto) {
  const b = so(d.barras), l = so(d.linha), erros: string[] = []
  if (b.length !== 44) erros.push('código de barras com tamanho inválido')
  else {
    if (mod11Barras(b.slice(0, 4) + b.slice(5)) !== Number(b[4])) erros.push('dígito verificador do código de barras não confere')
    if (l.length !== 47 || linhaDoCodigo(b) !== l) erros.push('linha digitável não corresponde ao código de barras')
    const valorBarras = Number(b.slice(9, 19)) / 100
    if (valorBarras > 0 && Math.abs(valorBarras - d.valor) > 0.005) erros.push(`valor no código (${moeda(valorBarras)}) diferente do boleto (${moeda(d.valor)})`)
  }
  return erros
}

/**
 * Linhas da descrição no boleto (pedido do usuário, 07/12/2026): sempre aparece "Honorários Mensais"; havendo despesas
 * extras (linhas "Descrição - 1.234,56", formato dos Ajustes de boletos), o honorário sai com o seu valor
 * (= valor do boleto − despesas), em primeiro, seguido das despesas. Outras linhas (ex.: nota de recálculo) continuam no fim.
 * Boleto só de despesas (soma das despesas ≥ valor) não ganha a linha de honorários.
 */
export function descricaoBoleto(descricao: string, valor: number) {
  const linhas = (descricao || '').replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean)
  const ehHonorario = (l: string) => /^honor[áa]rios?\s+mensa/i.test(l)
  const valorDe = (l: string) => { const m = l.match(/\s-\s(\d{1,3}(?:\.\d{3})*,\d{2})$/); return m ? Number(m[1].replace(/\./g, '').replace(',', '.')) : null }
  const despesas = linhas.filter(l => !ehHonorario(l) && valorDe(l) !== null)
  const outras = linhas.filter(l => !ehHonorario(l) && valorDe(l) === null)
  const honorario = Math.round((valor - despesas.reduce((t, l) => t + valorDe(l)!, 0)) * 100) / 100
  const fmt = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const hon = honorario <= 0.005 ? [] : [despesas.length ? `Honorários Mensais - ${fmt(honorario)}` : 'Honorários Mensais']
  return [...hon, ...despesas, ...outras]
}

/** Código de barras Intercalado 2 de 5 (padrão FEBRABAN), barra larga = 3 finas — mesmo tamanho do boleto do Asaas */
function desenharBarras(pdf: jsPDF, codigo: string, x: number, y: number, largura = 110, altura = 13.6) {
  const PADROES = ['00110', '10001', '01001', '11000', '00101', '10100', '01100', '00011', '10010', '01010']
  const elementos: number[] = [1, 1, 1, 1]   // início: fina barra, fino espaço, fina barra, fino espaço
  for (let i = 0; i < codigo.length; i += 2) {
    const a = PADROES[Number(codigo[i])], b = PADROES[Number(codigo[i + 1])]
    for (let k = 0; k < 5; k++) elementos.push(a[k] === '1' ? 3 : 1, b[k] === '1' ? 3 : 1)   // barra (1º dígito), espaço (2º)
  }
  elementos.push(3, 1, 1)                     // fim: larga barra, fino espaço, fina barra
  const unidade = largura / elementos.reduce((s, e) => s + e, 0)
  pdf.setFillColor(0, 0, 0)
  let cx = x
  elementos.forEach((e, i) => { if (i % 2 === 0) pdf.rect(cx, y, e * unidade, altura, 'F'); cx += e * unidade })
}

const dataBr = (iso: string) => iso ? iso.slice(0, 10).split('-').reverse().join('/') : ''
const fmtDoc = (d: string) => {
  const n = so(d)
  if (n.length === 14) return n.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5')
  if (n.length === 11) return n.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4')
  return d
}
const fmtFone = (t: string) => {
  const n = so(t)
  if (n.length === 11) return `(${n.slice(0, 2)}) ${n.slice(2, 7)}-${n.slice(7)}`
  if (n.length === 10) return `(${n.slice(0, 2)}) ${n.slice(2, 6)}-${n.slice(6)}`
  return t
}
const pct = (v: number) => `${v.toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`
/** Multa em reais (o Asaas imprime "R$ 21,61 de multa" mesmo quando cadastrada em %) */
const multaReais = (d: DadosBoleto) => !d.multa?.value ? 0 : d.multa.type === 'FIXED' ? d.multa.value : Math.round(d.valor * d.multa.value) / 100

// ---------- Recursos do boleto (carregados uma vez): fonte Roboto (a mesma do Asaas), logo da conta e logo do Asaas ----------
const TEXTO: [number, number, number] = [33, 37, 41]
const AZUL_ASAAS: [number, number, number] = [0, 48, 185]
const CINZA_LINHA: [number, number, number] = [223, 223, 223]

async function buscarArquivo(url: string) {
  const r = await fetch(url)
  if (!r.ok) throw new Error(url)
  return r.blob()
}
const paraBase64 = (blob: Blob) => new Promise<string>((ok, erro) => {
  const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = erro; r.readAsDataURL(blob)
})
let recursos: Promise<{ medium: string | null; bold: string | null; logo: string | null; logoTipo: 'JPEG' | 'PNG'; asaas: string | null; pix: string | null }> | null = null
function carregarRecursos() {
  recursos ??= (async () => {
    const tentar = async (url: string) => { try { return await paraBase64(await buscarArquivo(url)) } catch { return null } }
    const [medium, bold, logoJpg, asaasB64, pixB64] = await Promise.all([
      tentar('/fonts/Roboto-Medium.ttf'), tentar('/fonts/Roboto-Bold.ttf'), tentar('/logo-boleto.jpg'), tentar('/asaas-boleto.png'), tentar('/pix-icone.png'),
    ])
    const asaas = asaasB64 && `data:image/png;base64,${asaasB64}`, pix = pixB64 && `data:image/png;base64,${pixB64}`
    if (logoJpg) return { medium, bold, logo: `data:image/jpeg;base64,${logoJpg}`, logoTipo: 'JPEG' as const, asaas, pix }
    const l = await carregarLogo()
    return { medium, bold, logo: l?.url || null, logoTipo: 'PNG' as const, asaas, pix }
  })()
  return recursos
}

/** Ícone de código de barras ao lado de "Linha digitável" */
function iconeBarras(pdf: jsPDF, x: number, y: number) {
  pdf.setFillColor(...TEXTO)
  ;[[0, 0.35], [0.6, 0.2], [0.95, 0.35], [1.55, 0.2], [1.9, 0.35], [2.5, 0.2], [2.85, 0.35], [3.45, 0.2]].forEach(([dx, w]) => pdf.rect(x + dx, y, w, 2.3, 'F'))
}

/**
 * Desenha UM boleto na página atual do jsPDF (A4, mm), IGUAL ao boleto do Asaas: posições, tamanhos de letra e pesos
 * medidos no PDF oficial (07/12/2026). Fonte Roboto Medium (texto) e Roboto Bold (destaques), como no Asaas.
 * Coordenadas: "fundo" = base da caixa do texto (medida do PDF oficial); a linha de base fica um pouco acima.
 */
export async function desenharBoleto(pdf: jsPDF, d: DadosBoleto, b: Beneficiario) {
  const rec = await carregarRecursos()
  const fonte = rec.medium && rec.bold && pdf.getFontList().Roboto ? 'Roboto' : 'helvetica'
  const linha = so(d.linha), barras = so(d.barras), banco = barras.slice(0, 3)
  const hoje = dataBr(new Date().toLocaleDateString('sv-SE'))
  const multa = multaReais(d), juros = d.juros?.value || 0
  const temPix = !!d.pixImagem

  // texto pela base da caixa medida no PDF oficial (a linha de base fica 24% do tamanho acima)
  const T = (t: string | string[], x: number, fundo: number, pt: number, o: { neg?: boolean; azul?: boolean; alinhar?: 'right' } = {}) => {
    pdf.setFont(fonte, o.neg ? 'bold' : 'normal'); pdf.setFontSize(pt); pdf.setTextColor(...(o.azul ? AZUL_ASAAS : TEXTO))
    pdf.text(t, x, fundo - pt * 0.3528 * 0.24, { align: o.alinhar, lineHeightFactor: 1.2 })
  }
  const caber = (t: string, pt: number, max: number) => { pdf.setFont(fonte, 'normal'); pdf.setFontSize(pt); return pdf.splitTextToSize(t, max)[0] as string }

  // ---------- Saudação ----------
  T(caber(`Olá, ${d.pagador}`, 12.12, 186), 11.12, 15.99, 12.12, { azul: true })
  T('Aqui está seu boleto.', 11.12, 20.88, 12.12)

  // ---------- Logo da conta + beneficiário ----------
  if (rec.logo) pdf.addImage(rec.logo, rec.logoTipo, 11.32, 32.47, 34.64, 29.35, 'logo-boleto', 'FAST')   // mesmo apelido: entra uma vez só no PDF
  T(caber(b.nome, 12.12, 146), 50.85, 37.39, 12.12)
  const cidadeUf = [b.cidade, b.uf].filter(Boolean).join(' - ')
  ;[b.cnpj && `CNPJ: ${fmtDoc(b.cnpj)}`, b.endereco, cidadeUf, b.cep && `CEP: ${so(b.cep)}`, b.telefone && fmtFone(b.telefone), b.email]
    .filter(Boolean).forEach((t, i) => T(caber(t as string, 8.08, 146), 50.85, 44.17 + i * 4.89, 8.08))

  // ---------- Cartões: vencimento, valor, após o vencimento ----------
  const apos = [multa ? `${moeda(multa)} de multa` : '', juros ? `${pct(juros)} de juros ao mês` : ''].filter(Boolean).join(' + ')
  ;([[12.54, 'Vencimento', dataBr(d.vencimento), false], [59.61, 'Valor', moeda(d.valor), false], [106.6, 'Após o vencimento', apos || 'Sem multa e juros', true]] as const)
    .forEach(([x, rotulo, valor, menor]) => {
      pdf.setFillColor(248, 249, 250); pdf.setDrawColor(...CINZA_LINHA); pdf.setLineWidth(0.2)
      pdf.roundedRect(x, 75.5, 45.64, 24.21, 1.6, 1.6, 'FD')
      T(rotulo, x + 4.49, 83.3, 8.08)
      if (menor) T(pdf.splitTextToSize(valor, 38), x + 4.49, 90.43, 8.08, { azul: true })
      else T(valor, x + 4.49, 90.78, 9.82, { azul: true })
    })
  pdf.setFillColor(...CINZA_LINHA); pdf.rect(11.12, 103.1, 187.67, 0.2, 'F')

  // ---------- Como realizar o pagamento ----------
  T('Como realizar o pagamento:', 11.12, 112.79, 12.12)
  iconeBarras(pdf, 11.3, 117.4)
  T('Linha digitável', 16.82, 120.33, 9.82)
  T(formatarLinha(linha), 16.82, 125.28, 8.08, { azul: true })
  desenharBarras(pdf, barras, 11.12, 128.86, 110.04, 13.24)
  if (temPix) {
    if (rec.pix) pdf.addImage(rec.pix, 'PNG', 165.29, 115.38, 3.85, 3.85, 'icone-pix', 'FAST')
    T('Pague o boleto com Pix', 170.67, 117.38, 6.35)
    T('usando o QRcode abaixo', 170.67, 119.63, 6.35)
    pdf.addImage(d.pixImagem!, 'PNG', 161.1, 119.69, 38.71, 38.71, `pix-${d.id}`, 'FAST')
  }
  pdf.setFillColor(...CINZA_LINHA); pdf.rect(11.12, temPix ? 161.38 : 145.9, 187.67, 0.2, 'F')

  // ---------- Corte ----------
  pdf.setDrawColor(...TEXTO); pdf.setLineWidth(0.204); pdf.setLineDashPattern([0.79, 0.79], 0)
  pdf.line(11.32, 169.1, 198.59, 169.1); pdf.setLineDashPattern([], 0)

  // ---------- Ficha de compensação ----------
  if (rec.asaas) pdf.addImage(rec.asaas, 'PNG', 11.32, 174.3, 22.42, 3.87, 'logo-asaas', 'FAST')
  T(banco, 38.22, 181.05, 14.43, { neg: true })
  T(formatarLinha(linha), 197.85, 181.21, 11.55, { neg: true, alinhar: 'right' })

  const L = 11.2, R = 198.7, C = 153.2
  pdf.setDrawColor(...TEXTO); pdf.setLineWidth(0.2)
  const rot = (t: string, x: number, fundo: number) => T(t, x, fundo, 5.77)
  // linha da tabela: rótulos 1,15 mm e valores 1,75 mm à direita da divisória
  const linhaTab = (topo: number, base: number, campos: [string, string, number, boolean?][]) => {
    pdf.rect(L, topo, R - L, base - topo)
    for (const [r, v, x, neg] of campos) {
      if (x > L) pdf.line(x, topo, x, base)
      rot(r, x + 1.15, topo + 3.13)
      if (v) T(v, x + 1.75, topo + 6.79, 8.08, { neg })
    }
  }
  linhaTab(181.43, 188.16, [['Local de pagamento', 'Pagável em qualquer banco ou casa lotérica', L], ['Data de Vencimento', dataBr(d.vencimento), C, true]])
  linhaTab(188.16, 194.88, [['Beneficiário', caber(b.nome, 8.08, 115.7 - L - 3), L], ['CPF/CNPJ do Beneficiário', fmtDoc(b.cnpj), 115.7],
    ['Agência / Código beneficiário', [b.agencia, b.conta].filter(Boolean).join(' / '), C]])
  linhaTab(194.88, 201.6, [['Data do Documento', hoje, L], ['N° Documento', d.fatura || '', 37.5], ['Espécie Doc.', 'DM', 65.2], ['Aceite', 'N', 91.45],
    ['Data Processamento', hoje, 113.45], ['Nosso Número', d.nossoNumero, C]])
  linhaTab(201.6, 208.32, [['Uso do banco', '', L], ['Carteira', '1', 39.55], ['Espécie', 'REAL', 67.85], ['Quantidade', '', 96.1], ['Valor', '', 124.65],
    ['Valor do Documento', moeda(d.valor), C, true]])

  // Instruções + coluna de deduções/acréscimos
  const yi = 208.32, yf = 241.95
  pdf.rect(L, yi, R - L, yf - yi); pdf.line(C, yi, C, yf)
  rot('Instruções (Texto de responsabilidade do beneficiário)', 12.54, 211.48)
  ;([['(-) Desconto / Abatimentos', yi], ['(-) Outras deduções', 215.04], ['(+) Mora / Multa', 221.73], ['(+) Outros acréscimos', 228.5], ['(=) Valor cobrado', 235.19]] as const)
    .forEach(([r, y], i) => { if (i) pdf.line(C, y, R, y); rot(r, 153.96, y + 2.73) })
  const instr: string[] = []
  if (multa || juros) instr.push(`Após o vencimento aplicar ${[multa ? `multa de ${moeda(multa)}` : '', juros ? `juros de ${pct(juros)} ao mês` : ''].filter(Boolean).join(' e ')}.`)
  if (d.desconto?.value) {
    const dv = d.desconto.type === 'PERCENTAGE' ? Math.round(d.valor * d.desconto.value) / 100 : d.desconto.value
    instr.push(`Desconto de ${moeda(dv)} para pagamento até ${d.desconto.dueDateLimitDays ? `${d.desconto.dueDateLimitDays} dia(s) antes do vencimento` : 'o vencimento'}.`)
  }
  pdf.setFont(fonte, 'normal'); pdf.setFontSize(8.66)
  for (const l of descricaoBoleto(d.descricao, d.valor)) instr.push(...pdf.splitTextToSize(l, C - 14.5))
  // até 5 linhas no tamanho do Asaas; mais que isso, a letra diminui para caber antes do "Fatura disponível em"
  const passo = Math.min(3.665, (233.9 - 219.27) / Math.max(1, instr.length - 1))
  instr.slice(0, 9).forEach((l, i) => T(l, 13.16, 219.27 + i * passo, Math.min(8.66, 8.66 * passo / 3.665)))
  const link = (d.faturaUrl || '').replace(/^https?:\/\/(www\.)?/, '')
  if (link) T(`Fatura disponível em: ${link}`, 13.16, 238.01, 8.66)

  // Pagador
  pdf.rect(L, yf, R - L, 261.31 - yf)
  rot('Pagador', 12.34, 245.1)
  const docP = so(d.pagadorDoc)
  T(caber(`${d.pagador}${docP ? `, ${docP.length === 11 ? 'CPF' : 'CNPJ'}: ${fmtDoc(docP)}` : ''}`, 7.51, R - 14), 12.95, 249.12, 7.51)

  desenharBarras(pdf, barras, 11.32, 262.74, 110.04, 13.24)
  T('Autenticação Mecânica', 129.1, 266.65, 7.51)
  T('FICHA DE COMPENSAÇÃO', 198.6, 266.08, 8.08, { neg: true, alinhar: 'right' })
}

/** Gera um PDF com os boletos (um por página), em ordem; devolve o jsPDF */
export async function gerarBoletosPdf(lista: DadosBoleto[], b: Beneficiario) {
  const { jsPDF } = await import('jspdf')
  const pdf = new jsPDF({ unit: 'mm', format: 'a4' })
  const rec = await carregarRecursos()
  if (rec.medium && rec.bold) {
    pdf.addFileToVFS('Roboto-Medium.ttf', rec.medium); pdf.addFont('Roboto-Medium.ttf', 'Roboto', 'normal')
    pdf.addFileToVFS('Roboto-Bold.ttf', rec.bold); pdf.addFont('Roboto-Bold.ttf', 'Roboto', 'bold')
  }
  for (let i = 0; i < lista.length; i++) {
    if (i) pdf.addPage()
    await desenharBoleto(pdf, lista[i], b)
  }
  pdf.setProperties({ title: lista.length === 1 ? `Boleto ${lista[0].pagador}` : 'Boletos', subject: 'Boleto' })
  return pdf
}
