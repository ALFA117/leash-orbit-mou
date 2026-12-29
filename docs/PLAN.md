> **Original plan, written in Spanish on 13 December 2026 before the submission period, kept as a record.** The [README](../README.md) is the current description in English; some details below changed during the build.
>
> **About 13 December.** The day plan below says no project code would be written that day. In fact, project code was written on 13 December and committed that night in 13 commits, between 22:39 (`e122043`) and 23:43 (`3de1e6c`, UTC-6). Git records only when a commit was made, not how long the code took. Those commits hold channel-guard v1, the vendored channel and smart account, the TypeScript client, the attack suite and the first landing. They are pre-period work, listed in [CHANGELOG.md](../CHANGELOG.md#before-the-submission-period). The work done in the period is [everything after `3de1e6c`](https://github.com/ALFA117/leash-orbit-mou/compare/3de1e6c...main).
>
> **About "No existe" and "Primera política".** That is what we believed on 13 December. We no longer claim to be the first or the only one: Tollstream's policy also guards channels that do not exist yet, and Leash and Trickle solve it another way. See [What already exists, and what is new](../README.md#what-already-exists-and-what-is-new).

# Leash Orbit Mou — plan del proyecto

> **Pay-per-token AI agents on an on-chain leash.**
> Un agente de IA paga cada token que consume, en tiempo real, y el contrato —no el agente— decide hasta dónde puede gastar.

Hackathon: **Stellar Hacks: Full Orbit** (DoraHacks) · ALFA trabaja solo
Entregas: **14-dic-2026 10:00 → 29-dic-2026 14:00**, ampliada al **1-ene-2027 11:00** (hora de México, UTC-6)
Premios: $10k en XLM, top 10 · Página: https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail

---

## 1. El problema (la frase para el jurado)

Darle dinero a un agente de IA es peligroso. Si le hacen *prompt injection*, gasta todo lo que tenga a su alcance.
Y pagarle a otro agente por cada token es imposible on-chain: 1,000 tokens serían 1,000 transacciones.

**Leash Orbit Mou** resuelve las dos cosas a la vez:
1. **Pago por token** fuera de la cadena, con un canal de pago (2 transacciones en total, no 1,000).
2. **Una correa a nivel contrato**: el agente solo puede abrir canales con proveedores aprobados y dentro de un presupuesto diario. Aunque el agente se vuelva loco, lo peor que puede pasar está acotado por Soroban.

## 2. Qué ya existe y qué es nuestro

| Pieza | ¿Existe? | Qué hacemos |
|---|---|---|
| Canal de pago `one-way-channel` (depósito, recibos, settle, close, close_start, refund) | Sí, stellar-experimental, sin auditar | Lo usamos tal cual, desplegado en testnet |
| `@stellar/mpp` sesiones (cobro **por petición HTTP**) | Sí | Lo extendemos a **cobro por token en flujo continuo** |
| Smart Account Kit: context rules, signer delegado, política de spending-limit | Sí (OpenZeppelin stellar-accounts v0.8) | Lo usamos para la cuenta de Pepe |
| Política que limite **a quién** se le abre canal y **cuánto** se deposita por día | **No existe** | **La escribimos en Rust**: `channel-guard` |
| Corte del proveedor si deja de llegar el recibo | **No existe** | Lo escribimos |
| Demo de ataques con transacciones rechazadas | **No existe** | Lo escribimos |

**Lo nuevo y difícil es nuestro:** la política `channel-guard`, el flujo por token y los ataques.

## 3. Arquitectura

```
 Humano (passkey)
   │ configura: presupuesto diario, proveedores aprobados
   ▼
 Smart account de Pepe ──────────────────────────────┐
   context rule: CreateContract(wasm one-way-channel)│
   signer: llave delegada del agente Pepe            │
   policy: channel-guard  ◄── NUESTRO (Rust)         │
     • `to` ∈ lista de aprobados                     │
     • depósito ≤ presupuesto restante del día       │
   ▼                                                 │
 one-way-channel (uno por sesión, USDC testnet)      │
   ▲            ▲                                    │
   │ close /    │ recibos firmados (off-chain)       │
   │ settle     │ cada N tokens                      │
 Proveedor ◄──── Agente Pepe (Node) ─────────────────┘
 (Node, LLM con streaming SSE;
  corta si no llega el recibo)
```

- **Agente Pepe** (Node 22): pide respuesta en streaming, firma un recibo acumulado cada N tokens.
- **Proveedor** (Node 22): genera tokens con un LLM, sólo sigue si el recibo cubre lo entregado (holgura máxima: N tokens). Tiene un **modo tramposo** para la demo.
- **Demo web**: pantalla dividida, contador en vivo, botones de ataque, enlaces a stellar.expert.

## 4. Los 5 ataques (el corazón de la demo)

| # | Ataque | Quién lo bloquea | Prueba |
|---|---|---|---|
| 1 | Proveedor cobra con un recibo viejo | `one-way-channel` (solo paga la diferencia) | tx en testnet + test |
| 2 | Proveedor infla el monto del recibo | `one-way-channel` (firma inválida) | tx rechazada + test |
| 3 | Proveedor desaparece a media respuesta | `close_start` + `refund` tras la espera | 2 tx + test |
| 4 | Pepe (inyectado) abre canal con un proveedor no aprobado | **`channel-guard`** | tx rechazada + test |
| 5 | Pepe intenta depositar más del presupuesto del día | **`channel-guard`** | tx rechazada + test |
| bonus | Pepe deja de pagar a media respuesta | Proveedor corta el streaming | log + test |

## 5. Entregables

**Obligatorios (DoraHacks)**
- [ ] Repo público en GitHub `ALFA117/leash-orbit-mou`, con todo el código hecho a partir del 14-dic
- [ ] README: qué hace, para quién, cómo correrlo, qué es simulado
- [ ] `AGENTS.md` / "How to run" con un solo comando (`pnpm demo` o `make demo`)
- [ ] IDs de contratos y hashes de transacciones en testnet
- [ ] Envío en DoraHacks antes del 1-ene-2027 a las 11:00

**Del proyecto**
- [ ] Contrato `channel-guard` (Rust/Soroban) + pruebas, incluidas de propiedades/fuzzing
- [ ] Smart account de Pepe con la regla y la política instaladas en testnet
- [ ] Agente Pepe y proveedor con pago por token
- [ ] Demo web de una pantalla
- [ ] Sección "Why this is hard" + diagrama
- [ ] (si sobra tiempo) video de 2 min y demo en vivo en Vercel

## 6. Plan por días

| Fecha | Meta | Listo cuando… |
|---|---|---|
| 13-dic (hoy) | Instalar herramientas: Stellar CLI 30.0.1, Rust + target wasm, Node 22.12+, Raven MCP / Stellar Skills. Cuentas de testnet con fondos. **No escribir código del proyecto todavía.** | `stellar --version` y una cuenta fondeada |
| 14 | Crear repo. Desplegar `one-way-channel` en testnet y correr el ejemplo de sesión MPP | Primer recibo pagado y canal cerrado en testnet |
| 15–16 | Pago por token: proveedor con SSE, Pepe firma cada N tokens, corte si falta el recibo | Respuesta de un LLM pagada token por token, 2 tx en total |
| 17 | Smart account de Pepe con Smart Account Kit: passkey del humano + signer delegado del agente | Pepe abre un canal desde su smart account |
| 18–20 | **`channel-guard`** en Rust: valida `to` y depósito diario sobre `CreateContract(wasm canal)` + pruebas | Ataques 4 y 5 rechazados en `cargo test` |
| **21** | 🚩 **Control**: todo junto en testnet | Pepe paga por token desde la smart account con la correa activa |
| 22–23 | Ataques 1–3 y modo tramposo del proveedor; guardar los hashes | 5 ataques con su tx en testnet |
| 24–25 | Demo web: contador, comparación "sin canal", botones de ataque | Se ve todo en una pantalla |
| 26–27 | README, AGENTS.md, diagrama, "Why this is hard"; clonar en carpeta limpia y correr el comando único | Un tercero lo levanta sin preguntar |
| 28 | Colchón · video · Vercel | — |
| 29 | **Enviar antes de las 12:00** | Envío confirmado en DoraHacks |

**Si el 21-dic no está todo junto:** el modo tramposo y los ataques 1–3 se quedan solo como pruebas (`cargo test`), sin botones en la demo. Primero que funcione (30 pts).

## 7. Riesgos

1. **`channel-guard` sobre `CreateContract`**: hay que confirmar que la política puede leer los argumentos del constructor del canal (`to`, depósito). Si no puede, plan B: la regla se pone en `CallContract(USDC)` y la política valida el `transfer` hacia el canal, más un registro de canales aprobados. **Revisarlo el 17-dic antes de escribir la política.**
2. El contrato del canal y los kits de smart account **no están auditados**: todo en testnet, con montos de prueba, y decirlo en el README.
3. "Pay per token" está en la lista de ideas de los organizadores: otros pueden hacerlo. Nos diferencia la correa (`channel-guard`) y los ataques.
4. Solo cuenta lo hecho durante el hackathon: todo commit de código a partir del 14-dic.

## 8. Cómo califican y dónde sumamos

| Criterio | Pts | Cómo lo cubrimos |
|---|---|---|
| Que funcione | 30 | Un comando, todo en testnet con hashes verificables |
| Innovación | 25 | Primera política on-chain que pone correa a los canales de pago de un agente + pago por token |
| Uso real | 25 | Cualquiera que le dé dinero a un agente (Pepe, APIs de IA, MCP de pago) |
| Código | 20 | Pruebas de ataques, fuzzing de la política, README honesto |

## 9. Referencias

- MPP sesiones: https://developers.stellar.org/docs/build/agentic-payments/mpp/channel-guide
- one-way-channel: https://github.com/stellar-experimental/one-way-channel
- Smart Account Kit: https://github.com/stellar/smart-account-kit
- Delegated auth (Protocol 27): https://developers.stellar.org/docs/build/smart-contracts/example-contracts/delegate-auth
- Fuzzing: https://developers.stellar.org/docs/build/guides/testing/fuzzing
- Raven MCP: https://raven.stellar.org/mcp · Stellar Skills: https://skills.stellar.org/
- Versiones: CLI 30.0.1 · Soroban SDK 30.0.0 · JS SDK 17.4.0 · Node ≥ 22.12
- Telegram: https://t.me/+xbR70co9lYU1YmQx

## 10. Entorno listo (13-dic)

- Rust 1.100.1 + target `wasm32v1-none`, rustfmt, clippy · Stellar CLI 30.0.1 · Node 26 · pnpm 12
- Llaves en el keystore de la CLI (`stellar keys ls`), todas fondeadas en testnet:
  - `leash-pepe` GAANOAQZRFF7VYHRXCKZC6LNKQRYVKKVUNDJ424MXIQ6UZ5HL5Y6C3SQ (~474 USDC)
  - `leash-proveedor` GDOOB7ICNZSSKXCW7YMMIRACJFXHM5RQ2A2LIRVGOUOXNHGCMNFPV6MW
  - `leash-humano` GDNABENUCFJR32OIPNQNFJWFNYMCV35FBTBL7ZPE4UX7HCPPWBVIMULH (~474 USDC)
  - `leash-deployer` GAFKYAZVH3LAZIMUEUUWRSLUL4PO5QNJSARXFB3YVJJ3B22DE366Z7LE
- USDC testnet: `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` · SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`
- `.mcp.json`: Raven y Stellar Docs · `.claude/skills/stellar-*`: skills oficiales de SDF

## 11. Hallazgos de la noche del 13-dic (pruebas fuera del repo, no cuentan como código del proyecto)

**Regla:** solo se puntúa lo hecho del 14-dic 10:00 al cierre (1-ene-2027 11:00 tras la prórroga), y se juzga el repo tal como esté en la fecha límite. Todo esto fue en una carpeta temporal; el repo se crea el 14-dic con la cuenta **alfa117**.

1. **La política sí puede leer el canal.** Al desplegar un contrato con constructor, la smart account recibe `CreateContractWithCtorHostFn` con `constructor_args` → `channel-guard` puede leer `to` y `amount`. ✅ Riesgo 1 resuelto.
2. **OpenZeppelin ya tiene `recipient_guard`** (lista de destinatarios para agentes) y `spending_limit`. **Pero no sirven para canales:** el depósito al canal es un `transfer` hacia una dirección de contrato **nueva en cada sesión**, que nunca puede estar en la lista. Ese es el hueco exacto que llena `channel-guard`:
   - En el contexto `CreateContract(wasm del canal)`: valida `to` ∈ aprobados y `amount` ≤ presupuesto del día; calcula la dirección del canal que se va a crear y la guarda como "aprobada para X".
   - En el contexto `transfer` del USDC: solo deja pasar si `to` es ese canal recién aprobado y el monto coincide.
   - Es el argumento de innovación: "las políticas existentes no pueden proteger pagos por canal; esta sí".
3. **Canal oficial probado en testnet con USDC** (wasm `aec40188…3565`):
   - Recibo viejo → el contrato paga 0 (no falla, pero no roba). En la demo hay que mostrarlo así: "intentó cobrar, recibió 0".
   - Monto inflado → `Error(Crypto, InvalidInput)`. ✅
   - Cierre honesto → el resto regresa a Pepe. ✅
4. **El SDK de MPP publicado en npm (`@stellar/mpp` 0.7.1) está roto con el Protocol 30**: fija `stellar-sdk` 15, que no lee el XDR actual (`unknown StellarValueType member for value 3`). El arreglo está en `main` de github.com/stellar/stellar-mpp-sdk pero sin publicar (issue #108). **Usar el SDK compilado desde `main`** (o un commit fijo) con `stellar-sdk` 17.4.0 y `mppx` 0.13.x. La doc además está atrasada: el cliente exige `allowedChannels`.
5. **Medición:** con el SDK, 50 pagos = 2 transacciones en la cadena, pero **~400 ms por pago** (simula `prepare_commitment` en la red cada vez). Un LLM saca un token cada 10–30 ms → **así no alcanza para pagar por token**.
6. **Solución probada:** armar los bytes del recibo localmente (XDR `ScVal::Map` de 4 campos, idénticos a `prepare_commitment`) → **~1.4 ms** armar+firmar+verificar. ~280× más rápido. Este es otro "por qué es difícil" medible para el README.

### Ajustes al plan
- Día 14: crear repo `ALFA117/leash-orbit-mou`, vendorizar/fijar el SDK de MPP desde `main` y desplegar el canal.
- Días 15–16: el pago por token usa recibos armados localmente; el SDK solo para abrir y cerrar.
- Días 18–20: `channel-guard` con los dos contextos (crear canal + transfer al canal recién creado). Primero, prueba de que la smart account entrega ambos contextos en el mismo `__check_auth`.
- Versiones: one-way-channel usa soroban-sdk 25, OpenZeppelin 28, la red pide 30 → compilar todo con soroban-sdk 30 y correr sus pruebas.

## 12. Diseño de `channel-guard` (investigado la noche del 13-dic, sin código)

**Cómo autoriza la smart account de OpenZeppelin (v0.8):** `__check_auth` recibe en una sola llamada **todos** los contextos de la transacción (uno por cada `require_auth`), el cliente elige una regla por contexto, y luego se llama `enforce()` de cada política **en orden**, contexto por contexto. Una política puede guardar estado entre contextos de la misma transacción.

**Qué pide permiso a Pepe en cada operación del canal** (leído del código de `one-way-channel`):

| Operación | Contextos que llegan a la smart account |
|---|---|
| Abrir canal | `CreateContractWithCtorHostFn(wasm, salt, [token, from, commitment_key, to, amount, refund_waiting_period])` → dentro, `transfer(from, canal, amount)` del USDC |
| Recargar | `canal.top_up(amount)` → dentro, `transfer(from, canal, amount)` |
| Cerrar por su lado | `canal.close_start()` y luego `canal.refund()` (el dinero solo puede volver a Pepe) |
| Settle / close del proveedor | No piden permiso a Pepe (los firma el proveedor con el recibo) |

**Decisión: una sola regla `Default` para la llave del agente, con `channel-guard` como única política.** Como los canales son contratos nuevos en cada sesión, no se puede hacer una regla `CallContract(canal)` por adelantado; por eso la política revisa todo y **rechaza cualquier cosa que no reconozca**.

`channel-guard` acepta solo esto:
1. **Crear canal:** el wasm es el del canal aprobado · `token` = USDC configurado · `from` = la smart account · `to` ∈ proveedores aprobados · `amount` ≤ presupuesto que queda hoy · `refund_waiting_period` ≤ máximo. Calcula la dirección del canal nuevo con `env.deployer().with_address(smart_account, salt).deployed_address()`, lo registra y descuenta el presupuesto. Deja anotado "espero un transfer de `amount` a esta dirección".
2. **`transfer` de USDC:** solo si `to` es el canal anotado en el paso anterior (o en un `top_up`) y el monto coincide exacto. Cualquier otro transfer → rechazado. Esto es lo que `recipient_guard` no puede hacer.
3. **`top_up` en un canal registrado:** monto ≤ presupuesto que queda hoy; descuenta y anota el transfer esperado.
4. **`close_start` / `refund` en un canal registrado:** siempre se permiten (no pueden sacar dinero hacia nadie más que Pepe).
5. Siempre exige al menos una firma autenticada de la regla.

**Presupuesto diario:** ventana por fecha del ledger (Protocol 30 trae timestamps en milisegundos). Lo configura solo el humano (regla de administración con su passkey).

**Ataques que bloquea (además de los del canal):**
- Pepe inyectado abre canal con un proveedor no aprobado → rechazado en (1).
- Pepe deposita o recarga más del presupuesto → rechazado en (1)/(3).
- Pepe intenta un `transfer` directo de USDC a cualquiera → rechazado en (2).
- Pepe intenta llamar cualquier otro contrato → rechazado (regla Default + política que no lo reconoce).

**Pendiente de comprobar con código (día 18):** que el orden de contextos sea primero el `CreateContract` y luego su `transfer`; si llega al revés, la política guarda el transfer esperado y lo cuadra al final de la misma transacción.
