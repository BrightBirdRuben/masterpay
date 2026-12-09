# Master Pay intake — testfase en CollectOnline-koppeling

## Fase 1: de intake testen

De website is nu ingericht als testomgeving om het klantpad te beoordelen:

1. De bezoeker start de intake vanaf de homepage.
2. De bezoeker kiest één factuur: PDF, JPG, PNG of XML.
3. De tekstlaag van PDF's wordt lokaal in de browser gelezen; scans en foto's worden lokaal met Tesseract.js uitgelezen.
4. De bezoeker vult ontbrekende gegevens aan en controleert alle herkende velden.
5. De bezoeker doorloopt saldo, communicatie, bewijsstukken en dossiercheck.
6. De laatste knop toont een testbevestiging. Er wordt niets naar Master Incasso of CollectOnline verzonden of opgeslagen.

De factuur blijft in de browsersessie. PDF.js, Tesseract.js en taalbestanden worden wel vanaf publieke CDN's geladen; de factuur zelf wordt niet naar die diensten gestuurd. De herkenning is een hulpmiddel en moet door de bezoeker worden gecontroleerd.

## Fase 2: CollectOnline

`api/intake.js` is een voorbereiding voor de latere serverkoppeling. De huidige intakepagina roept dit endpoint nog niet aan. De API-sleutel staat dus niet in de browser en wordt nu niet gebruikt. Zonder geconfigureerde Vercel-variabelen retourneert het endpoint alleen de status `not-configured` of weigert het een POST; het bewaart geen gegevens.

Na aankoop en toegang tot de acceptatie-omgeving kan de intake worden gekoppeld aan de adapter en kan de API-payload worden getest. Eerst moet CollectOnline bevestigen dat de API-key de benodigde incasso-/agentrechten heeft en welke standaardinstellingen bij het aanmaken van schuldeisers moeten worden gebruikt.

## API-grens

`GET /api/intake` geeft alleen aan of de integratie geconfigureerd is.

`POST /api/intake` verwacht JSON met `creditor`, `debtor`, `invoice` en een base64 `file`. Dit endpoint stuurt niets door zolang `COLLECTONLINE_ENABLED` niet exact `true` is of de noodzakelijke configuratie ontbreekt.

De functie gebruikt de CollectOnline REST-endpoints:

- `GET/POST /api/creditor`
- `GET/POST /api/debtor`
- `POST /api/invoice`
- `POST /api/dossier/{uuid}/attachment`

Het factuur-endpoint in de aangeleverde OpenAPI-documentatie bevat een afwijking: de tekst laat `debtor` óf `dossier` toe, terwijl het schema beide als verplicht markeert. De code gebruikt voorlopig `debtor` en laat `dossier` weg. Dat moet bij de eerste acceptatietest worden bevestigd.

## Vercel-variabelen na aankoop

Configureer als **Environment Variables** in Vercel (niet in GitHub):

- `COLLECTONLINE_ENABLED`: `true` pas nadat de acceptatie-omgeving is goedgekeurd
- `COLLECTONLINE_BASE_URL`: tenant/API-root zonder eindslash
- `COLLECTONLINE_API_KEY`: API-sleutel; nooit in de browser of repository
- `COLLECTONLINE_INVOICE_TYPE_UUID`: factuurtype-ID uit CollectOnline
- `COLLECTONLINE_CREDITOR_DEFAULTS_JSON` (optioneel): JSON met de standaardvelden `interestSettings`, `dossierMeta`, `invoiceMeta` en `useBaseCreditor`

Laat de eerste acceptatietest controleren of de API-sleutel de rol/rechten `incasso` heeft, of `useBaseCreditor: true` de gewenste instellingen erft, welke velden de API verplicht stelt, en hoe de attachment visibility moet worden ingesteld.

## Voorbereidingspunten voor fase 2

- Vercel body-parserlimiet: 4 MB; de voorbereide API-route accepteert daarom documenten tot 2,5 MB per bestand.
- Dit project heeft nog geen eigen klantenlogin, database, bewaartermijn, captcha of rate limiting. Schakel CollectOnline daarom pas live in nadat beveiliging, privacytekst, opslag/verwijdering en misbruikbeperking zijn ingericht.
- Het huidige API-endpoint maakt schuldeiser/debiteur/factuur aan. Het maakt nog geen klantaccount of login voor het CollectOnline-portaal aan. Dat is een afzonderlijke CollectOnline-functie/rechtenvraag.
- De Vercel-configuratie en exacte API-payload moeten in de acceptatie-omgeving worden bevestigd. Zonder die toegang kan een echte CollectOnline-aanvraag niet worden getest.
