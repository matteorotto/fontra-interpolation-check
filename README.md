# Controlla interpolazione — plugin per Fontra

Quando un glifo non si interpola, Fontra dice soltanto «paths are not compatible». Questo plugin confronta i master del glifo punto per punto e ti dice **che cosa** non corrisponde e **dove**: ti porta nel master giusto, seleziona i punti e li cerchia sul disegno.

Il plugin non modifica niente: controlla e basta.

## Nell'editor

In alto a sinistra sul disegno c'è un'etichetta che dice subito com'è il glifo:

- 🟢 **Si interpola**: tutti i master corrispondono punto per punto;
- 🟠 **Si interpola · avvisi**: si interpola, ma tra un master e l'altro la forma si deforma (vedi «Avvisi» qui sotto);
- 🔴 **Non si interpola · N problemi**.

L'etichetta si aggiorna da sola mentre disegni. Cliccala per aprire il pannello **Interpolazione**, che puoi aprire anche da **View → Controlla interpolazione**. Nel pannello trovi:

- **la griglia dei master** (peso × larghezza): verde = uguale al riferimento, rosso = non si interpola, arancione = avvisi. Il master con ● è il **riferimento**, cioè quello con cui vengono confrontati gli altri. Il plugin sceglie il gruppo più grande di master uguali tra loro e, a parità, quello con il master predefinito: di solito è Regular. Clic su un master per andarci;
- **l'elenco dei problemi**, numerati. Clic su un problema: il plugin va nel master sbagliato, seleziona i punti interessati e li porta in vista, fuori dal pannello. Sul disegno i punti sono cerchiati con lo stesso numero:
  - 🔴 cerchio pieno: il punto che non va;
  - ◌ cerchio tratteggiato: dove manca un punto;
  - 🔵 blu: il punto corrispondente nel master di riferimento (si vede quando sei in quel master: clicca «in Regular ●»);
  - 🟣 viola: il punto iniziale del contorno;
- **Numeri dei punti**: mostra sul disegno il numero di ogni contorno (c1, c2…) al suo punto iniziale, una freccia con la direzione e il numero di ogni punto sul contorno. Utile per confrontare a occhio due master: passa da uno all'altro e guarda se i numeri sono negli stessi posti.

## Che cosa trova

**Errori** (il glifo non si interpola):

| Problema | Che cosa ti dice |
|---|---|
| Un punto in più | Dove sta e che punto è: un **punto doppio** (due punti uno sopra l'altro), un **punto su un tratto dritto** (non si vede perché sta sulla linea), un punto che **divide una curva in due**, un angolo |
| Manca un punto | Dov'è nel master di riferimento e dove dovrebbe stare qui (cerchio tratteggiato) |
| Tratto dritto contro curvo | Anche quando la curva **sembra dritta**, perché ha le maniglie ritratte (nascoste dentro i punti) o allineate sulla linea |
| Curva cubica contro quadratica | Una curva TrueType in mezzo a curve PostScript |
| Punto iniziale diverso | Dove comincia il contorno qui e quale punto dovrebbe essere l'inizio (è già selezionato: tasto destro → **Imposta punto iniziale / Set Start Point**) |
| Direzione al contrario | Il contorno gira nel senso opposto (tasto destro → **Inverti direzione del contorno / Reverse Contour Direction**) |
| Contorni in ordine diverso | Quale contorno qui corrisponde a quale nel riferimento |
| Contorno aperto | Dove sono le due estremità, anche quando sono una sopra l'altra e il contorno sembra chiuso |
| Contorno in più o in meno | Anche quando non si vede: un **punto isolato** (un contorno di un punto solo), un **contorno doppio** esattamente sopra un altro, un contorno minuscolo o piatto |
| Componenti | Un componente in più, uno che manca, componenti in ordine diverso. Se un componente manca e ci sono contorni in più, il plugin ti avvisa che forse è stato scomposto |
| Componente che non si interpola | Per esempio H non va perché la I che usa come componente ha un problema: il link **Apri «I»** ti porta lì |
| Ancore | Un'ancora che manca, una in più, una copiata due volte |
| Master nella stessa posizione | Due master con la stessa posizione sugli assi |

**Avvisi** (il glifo si interpola, ma la forma si deforma): punto iniziale diverso, direzione al contrario o contorni scambiati quando i tipi di punto per caso coincidono. In questi casi Fontra non dà errore, ma durante l'interpolazione i punti «viaggiano» verso il posto sbagliato e la forma si attorciglia.

Se Fontra segnala un errore che il confronto non riesce a spiegare (non dovrebbe succedere), il plugin mostra il messaggio di Fontra.

## Tutto il font

**File → Controlla l'interpolazione del font…**, nell'editor e nella panoramica del font. Controlla tutti i glifi (circa un secondo per 500 glifi) e li divide in:

- glifi che non si interpolano, con il problema e il master;
- glifi che non si interpolano **per colpa di un componente**, raggruppati per componente: sistemi quello e si sistemano tutti;
- glifi che si interpolano ma con avvisi.

Clic su un glifo per aprirlo, oppure sul nome di un master per aprirlo proprio in quel master. Nell'editor il resoconto si fa da parte: il bottone blu **↩ Resoconto interpolazione**, in basso a destra, lo riapre. **Copia resoconto** copia tutto come testo.

Come per gli altri plugin, il comando compare nella panoramica dopo che hai aperto un glifo da lì, o dopo aver aperto la panoramica dal menu **Font** di un editor.

## Come confronta i master

1. Raggruppa i master che hanno esattamente la stessa struttura: stessi contorni, stesso tipo di ogni punto, stessi componenti e ancore. Il gruppo più grande è il riferimento.
2. Confronta ogni altro master con il riferimento:
   - abbina i contorni per posizione e grandezza, non per ordine nel file (così si accorge dei contorni scambiati o in più);
   - in ogni contorno allinea i punti come si confrontano due versioni di un testo: trova il punto iniziale e la direzione migliori, poi i punti in più o in meno;
   - guarda le posizioni relative alla forma, quindi funziona anche tra master molto diversi (Light Compact e Bold Wide).
3. Fontra considera compatibili due master quando hanno, contorno per contorno, gli stessi punti nello stesso ordine e dello stesso tipo (sul contorno, maniglia cubica, maniglia quadratica). Il plugin usa la stessa regola: il «punto liscio» non conta.

## Installazione

1. Crea un repository **pubblico** su GitHub, per esempio `fontra-interpolation-check`.
2. Carica `plugin.json` e `interpolation-check.js` (va bene anche questo README) nella radice del repository.
3. Crea una release con tag `v1.0.0`.
4. In Fontra apri **Fontra → Plugin Manager**, premi **+** e scrivi `https://cdn.jsdelivr.net/gh/TUONOME/fontra-interpolation-check@v1.0.0`.
5. Ricarica l'editor.

Funziona con Fontra Pak 2026.10 e successivi.
