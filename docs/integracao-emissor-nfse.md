# Integração Siscon × Emissor NFS-e (Orgacon)

O Siscon (https://siscon-tau.vercel.app, aba **Notas Fiscais**) passa a ser a **fonte das notas da Orgacon** no lugar da planilha "Planilha Honorários.xlsx". O emissor NFS-e do computador do escritório continua sendo **quem emite**: o certificado A1, as regras de leiaute (NT 009), a trava de duplicidade, o registro local, o XML e o DANFSe ficam como estão. Notas de outros prestadores (Sâmela, GovernaCidade…) continuam fora do Siscon.

## Banco (Supabase, projeto `glffjwcikoyggdfuzgyw`)
- REST: `https://glffjwcikoyggdfuzgyw.supabase.co/rest/v1/`. A chave *publishable* (pública) está em `src/lib/supabase.ts` do repositório Siscon.
- Acesso só para usuário logado (RLS). O emissor entra com um **usuário próprio** criado em Authentication → Users (ex.: `emissor@…`). A senha fica **só no computador do escritório** (arquivo `.env` fora do Git), nunca no chat nem no código.
  - Login: `POST /auth/v1/token?grant_type=password` com `{email, password}` e cabeçalho `apikey: <publishable>`. A resposta traz `access_token`, que vale 1 h, e `refresh_token`.
  - Chamadas: cabeçalhos `apikey: <publishable>` e `Authorization: Bearer <access_token>`.
- **Nunca** usar a chave secreta (`service_role`).

### Tabela `notas_fiscais`
| coluna | uso |
|---|---|
| `id` (uuid) | identificador; guardar no registro local para não emitir duas vezes |
| `cliente_nome`, `cnpj` (só números), `cep` (só números ou vazio) | tomador (cópia do cadastro do Siscon) |
| `data` (date) | **data de competência** da NFS-e (equivale à coluna "Data" da planilha) |
| `valor` (numeric) | valor do serviço |
| `ref` (texto) | coluna "Ref." da planilha. O padrão é `MM/AAAA` do mês anterior (honorário pago em N é ref. N-1), mas pode ser texto livre ("9 e 10") |
| `status` | `rascunho` → `a_emitir` → `emitindo` → `emitida` ou `erro`; também `cancelada` |
| `p_trib_sn` | % de tributos do Simples informado pelo usuário ao finalizar (pTotTribSN) |
| `enviado_em`, `enviado_por` | quando e quem clicou em "Finalizar e emitir" (é a autorização de produção) |
| `numero_nfse`, `chave_acesso`, `emitida_em` | preenchidos pelo emissor |
| `erro` | mensagem da rejeição (código + texto), preenchida pelo emissor |

Trava no banco: nota `emitida` não pode ter valor, data ou CNPJ alterados, e nota `emitida` ou `emitindo` não pode ser excluída.

## O que o emissor precisa fazer
1. **Buscar a fila**: `GET notas_fiscais?status=eq.a_emitir&order=cliente_nome`.
2. **Pegar cada nota antes de emitir**: `PATCH notas_fiscais?id=eq.<id>&status=eq.a_emitir` com `{"status":"emitindo"}` e cabeçalho `Prefer: return=representation`.
   - Se voltar vazio, outra execução já pegou a nota ou o usuário cancelou o envio: pular.
3. **Emitir com as regras de hoje.** Clicar em "Finalizar e emitir" no Siscon é a confirmação de produção (substitui digitar CONFIRMAR). Valem as mesmas regras de hoje:
   - trava de duplicidade;
   - retenção das notas de prefeitura;
   - CPF sem endereço;
   - CEP vazio → Cadastro Nacional.
   Também se mantém o costume de não emitir no automático o que hoje exige pergunta.
4. **Gravar o resultado**:
   - deu certo: `PATCH notas_fiscais?id=eq.<id>` com `{"status":"emitida","numero_nfse":"806","chave_acesso":"…","emitida_em":"<ISO>","erro":null}`. Salvar também o XML (que o `emitir.py` hoje não guarda) e gerar o DANFSe como já é feito;
   - rejeitou ou precisa de decisão: `{"status":"erro","erro":"E1235 - …"}`. O usuário corrige no Siscon e finaliza de novo;
   - a recusa queima o número da DPS, então manter a validação de esquema antes do envio.
5. **Como rodar**: um comando ou botão no painel, "Emitir fila do Siscon", ou um vigia que consulta a fila a cada 1–2 min enquanto o painel estiver aberto. A tela do Siscon atualiza sozinha a cada 10 s enquanto houver nota aguardando.
6. **Notas emitidas por fora do Siscon** (emissão avulsa pelo painel do PC): de preferência, gravar também na tabela, com `status = emitida`, para o filtro do mês no Siscon mostrar tudo.

## Cadastro de clientes
O cadastro único é o do Siscon (`clientes`): razão social, `cnpj`, `cep` (novo), `logradouro`, `municipio`, `uf`, `email`. O emissor pode ler `GET clientes?select=id,razao_social,cnpj,cep,logradouro,municipio,uf,email&status=eq.Ativo`.
