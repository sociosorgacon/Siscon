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
  faturaUrl?: string; multa?: Encargo | null; juros?: Encargo | null; desconto?: (Encargo & { dueDateLimitDays?: number }) | null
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

const AZUL_ASAAS: [number, number, number] = [26, 64, 214]

/** Desenha UM boleto na página atual do jsPDF (A4, mm), no layout do boleto do Asaas */
export async function desenharBoleto(pdf: jsPDF, d: DadosBoleto, b: Beneficiario) {
  const L = 11, R = 198.6, W = R - L
  const linha = so(d.linha), barras = so(d.barras), banco = barras.slice(0, 3)
  const hoje = dataBr(new Date().toLocaleDateString('sv-SE'))
  const multa = multaReais(d), juros = d.juros?.value || 0
  const txt = (t: string | string[], x: number, y: number, o: { tam?: number; neg?: boolean; cor?: number | [number, number, number]; alinhar?: 'right' | 'center' } = {}) => {
    pdf.setFont('helvetica', o.neg ? 'bold' : 'normal'); pdf.setFontSize(o.tam ?? 8)
    const c = o.cor ?? 30; if (Array.isArray(c)) pdf.setTextColor(...c); else pdf.setTextColor(c)
    pdf.text(t, x, y, o.alinhar ? { align: o.alinhar } : undefined)
  }
  const ajustar = (t: string, max: number) => pdf.splitTextToSize(t, max)[0] as string

  // ---------- Saudação ----------
  txt(ajustar(`Olá, ${d.pagador}`, W), L, 15, { tam: 13, cor: AZUL_ASAAS })
  txt('Aqui está seu boleto.', L, 20, { tam: 12, cor: 30 })

  // ---------- Logo em moldura cinza + dados do beneficiário ----------
  pdf.setFillColor(170, 170, 170); pdf.rect(L, 32.3, 31.7, 29.6, 'F')
  pdf.setFillColor(255, 255, 255); pdf.rect(L + 3.5, 33.7, 27.8, 27.1, 'F')
  const logo = await carregarLogo()
  if (logo) {
    const lw = 26, lh = lw * logo.h / logo.w
    pdf.addImage(logo.url, 'PNG', L + 4.4, 33.7 + (27.1 - lh) / 2, lw, lh, 'logo-orgacon', 'FAST')   // mesmo apelido: o logo entra uma vez só no PDF
  }
  const xb = 50.8
  txt(ajustar(b.nome, R - xb), xb, 36.3, { tam: 12, cor: 30 })
  const cidadeUf = [b.cidade, b.uf].filter(Boolean).join(' - ')
  ;[b.cnpj && `CNPJ: ${fmtDoc(b.cnpj)}`, b.endereco, cidadeUf, b.cep && `CEP: ${so(b.cep)}`, b.telefone && fmtFone(b.telefone), b.email]
    .filter(Boolean).forEach((t, i) => txt(ajustar(t as string, R - xb), xb, 43.3 + i * 4.9, { tam: 8, cor: 30 }))

  // ---------- Cartões: vencimento, valor, após o vencimento ----------
  const cartao = (x: number, rotulo: string, valor: string, tam = 10.5) => {
    pdf.setFillColor(247, 248, 250); pdf.setDrawColor(226, 228, 232); pdf.setLineWidth(0.2)
    pdf.roundedRect(x, 75.5, 45.4, 24, 1.5, 1.5, 'FD')
    txt(rotulo, x + 4.4, 82, { tam: 8.5, cor: 30 })
    txt(pdf.splitTextToSize(valor, 38), x + 4.4, 89.3, { tam, cor: AZUL_ASAAS })
  }
  cartao(12.7, 'Vencimento', dataBr(d.vencimento))
  cartao(59.8, 'Valor', moeda(d.valor))
  const apos = [multa ? `${moeda(multa)} de multa` : '', juros ? `${pct(juros)} de juros ao mês` : ''].filter(Boolean).join(' + ')
  cartao(106.7, 'Após o vencimento', apos || 'Sem multa e juros', 8)
  pdf.setDrawColor(225); pdf.line(L, 103.2, R, 103.2)

  // ---------- Como realizar o pagamento ----------
  txt('Como realizar o pagamento:', L, 111.3, { tam: 12, cor: 30 })
  pdf.setFillColor(60, 60, 60)
  ;[0, 0.8, 1.6, 2.1, 2.6].forEach((dx, i) => pdf.rect(L + dx, 116, i % 2 ? 0.3 : 0.5, 2.4, 'F'))   // ícone de código de barras
  txt('Linha digitável', 16.9, 118.6, { tam: 9.5, cor: 30 })
  txt(formatarLinha(linha), 16.9, 124, { tam: 8, cor: AZUL_ASAAS })
  desenharBarras(pdf, barras, L, 128.4)
  pdf.setDrawColor(225); pdf.line(L, 146, R, 146)

  // ---------- Corte ----------
  pdf.setDrawColor(60); pdf.setLineWidth(0.2); pdf.setLineDashPattern([0.8, 0.6], 0); pdf.line(L, 169.3, R, 169.3); pdf.setLineDashPattern([], 0)

  // ---------- Ficha de compensação ----------
  pdf.setFont('helvetica', 'normal'); pdf.setFontSize(17); pdf.setTextColor(...AZUL_ASAAS)
  pdf.text('ASAAS', L, 179.3, { charSpace: 0.6 })
  txt(banco, 38, 179.8, { tam: 14, neg: true, cor: 20 })
  txt(formatarLinha(linha), R, 179.8, { tam: 11.5, neg: true, cor: 20, alinhar: 'right' })

  const C = 153   // coluna da direita
  pdf.setDrawColor(0); pdf.setLineWidth(0.2)
  const rot = (t: string, x: number, y: number) => txt(t, x + 1, y + 2.4, { tam: 5.5, cor: 20 })
  const val = (t: string, x: number, y: number, h: number, neg = false) => txt(t, x + 1.8, y + h - 0.9, { tam: 8, neg, cor: 20 })
  // linha da tabela: [rótulo, valor, x inicial, negrito?]
  const linhaTab = (y: number, h: number, campos: [string, string, number, boolean?][]) => {
    pdf.rect(L, y, W, h)
    for (const [r, v, x, neg] of campos) { if (x > L) pdf.line(x, y, x, y + h); rot(r, x, y); val(v, x, y, h, neg) }
  }
  linhaTab(181.5, 6.7, [['Local de pagamento', 'Pagável em qualquer banco ou casa lotérica', L], ['Data de Vencimento', dataBr(d.vencimento), C, true]])
  linhaTab(188.2, 6.7, [['Beneficiário', ajustar(b.nome, 116 - L - 3), L], ['CPF/CNPJ do Beneficiário', fmtDoc(b.cnpj), 116],
    ['Agência / Código beneficiário', [b.agencia, b.conta].filter(Boolean).join(' / '), C]])
  linhaTab(194.9, 6.7, [['Data do Documento', hoje, L], ['N° Documento', d.fatura || '', 37.6], ['Espécie Doc.', 'DM', 65.8], ['Aceite', 'N', 91.7],
    ['Data Processamento', hoje, 113.8], ['Nosso Número', d.nossoNumero, C]])
  linhaTab(201.6, 6.7, [['Uso do banco', '', L], ['Carteira', '1', 39.3], ['Espécie', 'REAL', 67.7], ['Quantidade', '', 96], ['Valor', '', 124.5],
    ['Valor do Documento', moeda(d.valor), C, true]])

  // Instruções + coluna de deduções/acréscimos
  const yi = 208.3, hi = 33.4
  pdf.rect(L, yi, W, hi); pdf.line(C, yi, C, yi + hi)
  rot('Instruções (Texto de responsabilidade do beneficiário)', L, yi)
  ;['(-) Desconto / Abatimentos', '(-) Outras deduções', '(+) Mora / Multa', '(+) Outros acréscimos', '(=) Valor cobrado'].forEach((r, i) => {
    const yy = yi + i * (hi / 5)
    if (i) pdf.line(C, yy, R, yy)
    txt(r, C + 1, yy + 2.2, { tam: 5.5, cor: 20 })
  })
  const instr: string[] = []
  if (multa || juros) instr.push(`Após o vencimento aplicar ${[multa ? `multa de ${moeda(multa)}` : '', juros ? `juros de ${pct(juros)} ao mês` : ''].filter(Boolean).join(' e ')}.`)
  if (d.desconto?.value) {
    const dv = d.desconto.type === 'PERCENTAGE' ? Math.round(d.valor * d.desconto.value) / 100 : d.desconto.value
    instr.push(`Desconto de ${moeda(dv)} para pagamento até ${d.desconto.dueDateLimitDays ? `${d.desconto.dueDateLimitDays} dia(s) antes do vencimento` : 'o vencimento'}.`)
  }
  for (const l of (d.descricao || '').replace(/\r/g, '').split('\n')) instr.push(...pdf.splitTextToSize(l, C - L - 6))
  txt(instr.slice(0, 6), 14, 218.3, { tam: 9, cor: 20 })
  const link = (d.faturaUrl || '').replace(/^https?:\/\/(www\.)?/, '')
  if (link) txt(`Fatura disponível em: ${link}`, 14, 237.2, { tam: 9, cor: 20 })

  // Pagador
  pdf.rect(L, yi + hi, W, 19.5)
  rot('Pagador', L, yi + hi)
  const docP = so(d.pagadorDoc)
  txt(ajustar(`${d.pagador}${docP ? `, ${docP.length === 11 ? 'CPF' : 'CNPJ'}: ${fmtDoc(docP)}` : ''}`, W - 4), 14, 248.2, { tam: 7.5, cor: 20 })

  desenharBarras(pdf, barras, L, 262.6)
  txt('Autenticação Mecânica', 129, 265.6, { tam: 7.5, cor: 30 })
  txt('FICHA DE COMPENSAÇÃO', R, 265.3, { tam: 7.5, neg: true, cor: 30, alinhar: 'right' })
}

/** Gera um PDF com os boletos (um por página), em ordem; devolve o jsPDF */
export async function gerarBoletosPdf(lista: DadosBoleto[], b: Beneficiario) {
  const { jsPDF } = await import('jspdf')
  const pdf = new jsPDF({ unit: 'mm', format: 'a4' })
  for (let i = 0; i < lista.length; i++) {
    if (i) pdf.addPage()
    await desenharBoleto(pdf, lista[i], b)
  }
  pdf.setProperties({ title: lista.length === 1 ? `Boleto ${lista[0].pagador}` : 'Boletos', subject: 'Boleto' })
  return pdf
}
