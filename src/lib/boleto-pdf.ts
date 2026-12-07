import type { jsPDF } from 'jspdf'
import { carregarLogo, AZUL, CINZA, type Escritorio } from './pdf-base'
import { moeda } from './format'

/**
 * Boleto montado pelo Siscon com os dados da API do Asaas (linha digitável, código de barras e Pix) —
 * sem baixar o PDF do site do Asaas, que bloqueia o IP da ponte quando recebe muitos downloads seguidos.
 * O boleto é o MESMO registrado no Asaas: o Siscon só desenha a impressão (ficha de compensação padrão).
 * Antes de desenhar, confere os dígitos verificadores e o valor: se algo não bater, o boleto NÃO é gerado.
 */
export type DadosBoleto = {
  id: string; valor: number; vencimento: string; descricao: string; fatura: string | null; nossoNumero: string
  linha: string; barras: string; pixPayload: string | null; pixImagem: string | null
  pagador: string; pagadorDoc: string
}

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

/** Nome do banco pelo código (3 primeiros dígitos do código de barras) */
const BANCOS: Record<string, string> = {
  '001': 'Banco do Brasil', '033': 'Santander', '077': 'Banco Inter', '104': 'Caixa', '208': 'BTG Pactual', '237': 'Bradesco',
  '260': 'Nu Pagamentos', '341': 'Itaú', '422': 'Safra', '461': 'Asaas IP', '536': 'Neon', '748': 'Sicredi', '756': 'Sicoob',
}

/** Código de barras Intercalado 2 de 5 (padrão FEBRABAN): 103 mm x 13 mm, barra larga = 3 finas */
function desenharBarras(pdf: jsPDF, codigo: string, x: number, y: number, largura = 103, altura = 13) {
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

/** Desenha UM boleto na página atual do jsPDF (A4, mm) */
export async function desenharBoleto(pdf: jsPDF, d: DadosBoleto, esc: Escritorio) {
  const L = 12, R = 198, W = R - L
  const linha = so(d.linha), barras = so(d.barras), banco = barras.slice(0, 3)
  const nomeBanco = BANCOS[banco] || `Banco ${banco}`
  const benef = `${esc.nome}${esc.cnpj ? ` · CNPJ ${esc.cnpj}` : ''}`
  const pagador = `${d.pagador}${d.pagadorDoc ? ` · ${so(d.pagadorDoc).length === 11 ? 'CPF' : 'CNPJ'} ${d.pagadorDoc}` : ''}`
  const txt = (t: string, x: number, y: number, o: { tam?: number; neg?: boolean; cor?: number | [number, number, number]; alinhar?: 'right' | 'center' } = {}) => {
    pdf.setFont('helvetica', o.neg ? 'bold' : 'normal'); pdf.setFontSize(o.tam ?? 8)
    const c = o.cor ?? 20; if (Array.isArray(c)) pdf.setTextColor(...c); else pdf.setTextColor(c)
    pdf.text(t, x, y, o.alinhar ? { align: o.alinhar } : undefined)
  }
  const rotulo = (t: string, x: number, y: number) => txt(t, x + 1, y + 2.6, { tam: 5.5, cor: 90 })
  pdf.setDrawColor(0); pdf.setLineWidth(0.2)

  // ---------- Parte de cima: identificação + Pix (para o cliente) ----------
  const logo = await carregarLogo()
  if (logo) pdf.addImage(logo.url, 'PNG', L, 10, 42, 42 * logo.h / logo.w, 'logo-orgacon', 'FAST')   // mesmo apelido: o logo entra uma vez só no PDF
  txt('BOLETO DE COBRANÇA', R, 15, { tam: 13, neg: true, cor: AZUL, alinhar: 'right' })
  txt(`Boleto registrado no Asaas · banco ${banco} · confira o beneficiário no app do seu banco`, R, 20, { tam: 7, cor: CINZA, alinhar: 'right' })
  let y = 30
  pdf.setFillColor(238, 243, 249); pdf.roundedRect(L, y, W, 26, 2, 2, 'F')
  txt('PAGADOR', L + 4, y + 6, { tam: 6.5, cor: CINZA }); txt(pdf.splitTextToSize(pagador, 120)[0], L + 4, y + 11, { tam: 10, neg: true })
  txt('VENCIMENTO', L + 4, y + 18, { tam: 6.5, cor: CINZA }); txt(dataBr(d.vencimento), L + 4, y + 23, { tam: 10, neg: true })
  txt('VALOR', R - 4, y + 6, { tam: 6.5, cor: CINZA, alinhar: 'right' }); txt(moeda(d.valor), R - 4, y + 13, { tam: 16, neg: true, cor: AZUL, alinhar: 'right' })
  if (d.fatura) txt(`Fatura ${d.fatura}`, R - 4, y + 23, { tam: 7, cor: CINZA, alinhar: 'right' })
  y += 32
  const linhasDesc: string[] = pdf.splitTextToSize((d.descricao || '').replace(/\r/g, ''), d.pixImagem ? W - 60 : W)
  if (linhasDesc.length) { txt('DESCRIÇÃO', L, y, { tam: 6.5, cor: CINZA }); pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8); pdf.setTextColor(40); pdf.text(linhasDesc.slice(0, 9), L, y + 4.5) }
  if (d.pixImagem) {
    pdf.addImage(d.pixImagem, 'PNG', R - 50, y - 3, 46, 46)
    txt('Pague com Pix', R - 27, y + 46, { tam: 8, neg: true, alinhar: 'center' })
    txt('aponte a câmera do app do banco', R - 27, y + 49.5, { tam: 6.5, cor: CINZA, alinhar: 'center' })
  }
  y = Math.max(y + 8 + Math.min(linhasDesc.length, 9) * 3.4, d.pixImagem ? y + 54 : 0)
  txt('Linha digitável', L, y, { tam: 6.5, cor: CINZA }); txt(formatarLinha(linha), L, y + 5, { tam: 11, neg: true })
  y += 12

  // ---------- Corte ----------
  pdf.setLineDashPattern([1.2, 1], 0); pdf.line(L, y, R, y); pdf.setLineDashPattern([], 0)
  txt('Corte aqui', R, y - 1.2, { tam: 6, cor: 140, alinhar: 'right' })
  y += 6

  // ---------- Ficha de compensação ----------
  txt(nomeBanco, L, y + 6, { tam: 11, neg: true })
  pdf.setLineWidth(0.6); pdf.line(L + 52, y + 1, L + 52, y + 8); pdf.line(L + 68, y + 1, L + 68, y + 8); pdf.setLineWidth(0.2)
  txt(banco, L + 60, y + 6.3, { tam: 12, neg: true, alinhar: 'center' })
  txt(formatarLinha(linha), R, y + 6.3, { tam: 10.5, neg: true, alinhar: 'right' })
  y += 9
  pdf.setLineWidth(0.5); pdf.line(L, y, R, y); pdf.setLineWidth(0.2)
  const colD = R - 46   // coluna da direita (vencimento, valores)
  const caixa = (h: number, campos: [string, string, number, number, boolean?][]) => {
    pdf.rect(L, y, W, h)
    for (const [r, v, x, xf, neg] of campos) {
      if (x > L) pdf.line(x, y, x, y + h)
      rotulo(r, x, y); txt(v, xf === R ? R - 2 : x + 1, y + h - 1.6, { tam: 8.5, neg, alinhar: xf === R ? 'right' : undefined })
    }
    y += h
  }
  caixa(8, [['Local de pagamento', 'Pagável em qualquer banco, lotérica ou app de banco até o vencimento', L, L], ['Vencimento', dataBr(d.vencimento), colD, R, true]])
  caixa(8, [['Beneficiário', pdf.splitTextToSize(benef, colD - L - 4)[0], L, L], ['Nosso número', d.nossoNumero || '—', colD, R]])
  caixa(8, [['Data do documento', dataBr(new Date().toLocaleDateString('sv-SE')), L, L], ['Nº do documento', d.fatura || '—', L + 36, L + 36], ['Espécie doc.', 'DM', L + 80, L + 80], ['Aceite', 'N', L + 102, L + 102], ['Espécie', 'R$', L + 118, L + 118], ['(=) Valor do documento', moeda(d.valor).replace('R$', '').trim(), colD, R, true]])
  const hInstr = 26
  pdf.rect(L, y, W, hInstr); pdf.line(colD, y, colD, y + hInstr)
  rotulo('Instruções (texto de responsabilidade do beneficiário)', L, y)
  pdf.setFont('helvetica', 'normal'); pdf.setFontSize(7); pdf.setTextColor(40)
  pdf.text(pdf.splitTextToSize((d.descricao || '').replace(/\r/g, ''), colD - L - 4).slice(0, 6), L + 1, y + 6)
  ;['(-) Desconto/Abatimento', '(+) Mora/Multa', '(=) Valor cobrado'].forEach((r, i) => { pdf.line(colD, y + (i + 1) * (hInstr / 3), R, y + (i + 1) * (hInstr / 3)); rotulo(r, colD, y + i * (hInstr / 3)) })
  y += hInstr
  pdf.rect(L, y, W, 11); rotulo('Pagador', L, y); txt(pdf.splitTextToSize(pagador, W - 4)[0], L + 1, y + 7.5, { tam: 8.5, neg: true })
  y += 11
  txt('Autenticação mecânica · Ficha de Compensação', R, y + 3, { tam: 6, cor: 90, alinhar: 'right' })
  desenharBarras(pdf, barras, L, y + 5)
}

/** Gera um PDF com os boletos (um por página), em ordem; devolve o jsPDF */
export async function gerarBoletosPdf(lista: DadosBoleto[], esc: Escritorio) {
  const { jsPDF } = await import('jspdf')
  const pdf = new jsPDF({ unit: 'mm', format: 'a4' })
  for (let i = 0; i < lista.length; i++) { if (i) pdf.addPage(); await desenharBoleto(pdf, lista[i], esc) }
  return pdf
}
