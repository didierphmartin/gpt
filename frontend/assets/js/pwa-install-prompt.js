/**
 * PWA install + setup wizard.
 *
 * Multi-step overlay shown after first paint settles. Steps:
 *   1. Language        — English / Français / Español. Drives the rest.
 *   2. Welcome         — quick overview of what's coming.
 *   3. Root folder     — showDirectoryPicker → handle stored in IndexedDB.
 *   4. Install         — deferredPrompt.prompt() → PWA install.
 *
 * iOS Safari has neither `beforeinstallprompt` nor `showDirectoryPicker`.
 * Folder step shows an unsupported notice; install step shows the manual
 * Share → Add to Home Screen instructions.
 *
 * TEST_MODE = true: wizard is shown on every session (even when already
 * installed) so the wording / flow can be iterated. Flip to false to enable
 * the 7-day snooze and skip-when-installed behavior.
 */

(function () {
    'use strict';

    // ---- constants -------------------------------------------------
    const SNOOZE_KEY = 'pwa-install-prompt-snooze';
    const NEVER_KEY  = 'pwa-install-prompt-disabled';
    const LANG_KEY   = 'ufs-wizard-lang';
    const SNOOZE_MS  = 7 * 24 * 60 * 60 * 1000;
    const SHOW_DELAY_MS = 3000;

    const HANDLE_DB    = 'universalfs';
    const HANDLE_STORE = 'handles';
    const HANDLE_KEY   = 'ufs-root-handle';

    // true shows the wizard on every visit, to iterate on its wording and flow.
    const TEST_MODE = false;

    // Hosted users rent LLM time; they have no keys to enter. The individual
    // edition ships with no keys by design, so this is where its one user
    // supplies their own. Corporate ships with no keys either, but both
    // endpoints this step calls require admin -- an ordinary corporate user
    // would get 403s and be told to do it in Settings, which is also
    // admin-only -- so only the admin can add them there, not here.
    const SHOW_KEYS_STEP = !!(window.APP_CONFIG && window.APP_CONFIG.GPT_EDITION === 'individual');

    // The eight providers the container seeds into system_llm_settings with an
    // empty api_key. This step fills those rows in; it does not create them.
    // `url` is the vendor link each row is seeded with -- shown as the
    // endpoint placeholder; entering an entry point (a gateway serving
    // several providers) replaces it.
    const KEY_PROVIDERS = [
        { key: 'claude',   label: 'Claude',   where: 'console.anthropic.com',       url: 'https://api.anthropic.com' },
        { key: 'openai',   label: 'OpenAI',   where: 'platform.openai.com/api-keys', url: 'https://api.openai.com' },
        { key: 'gemini',   label: 'Gemini',   where: 'aistudio.google.com/apikey',  url: 'https://generativelanguage.googleapis.com/v1beta' },
        { key: 'grok',     label: 'Grok',     where: 'console.x.ai',                url: 'https://api.x.ai' },
        { key: 'deepseek', label: 'DeepSeek', where: 'platform.deepseek.com',       url: 'https://api.deepseek.com' },
        { key: 'kimi',     label: 'Kimi',     where: 'platform.moonshot.ai',        url: 'https://api.moonshot.ai' },
        { key: 'glm',      label: 'GLM 5.2',  where: 'z.ai',                        url: 'https://api.z.ai/api/paas/v4' },
        { key: 'gamma4',   label: 'Gamma4',   where: 'self-hosted',                 url: 'https://g4eb.yellowbrickroad.info' },
    ];

    // ---- translations ---------------------------------------------
    const STRINGS = {
        en: {
            'welcome.what':   'SynergyAI Studio is a development tool for building AI agents and the work they do together. It works with the major AI providers, so each step can use the model that suits it best.',
            'welcome.engine': 'At its heart is a powerful workflow engine: design multi-step workflows on a canvas, where agents use tools, search the web, read your files and hand work to one another. Then compile any workflow into a standalone Python program for LangGraph, Google ADK, Microsoft Agent Framework or NVIDIA OO Agents, and run it on your own machine.',
            'welcome.skills': 'Skills turn your procedures into intelligent, reusable steps that agents follow. Advanced features keep them sharp: self-healing diagnoses a skill from its traces and repairs it for you.',
            'welcome.bkeys':  'Add your own AI provider keys — nothing is shipped with this app.',
            'step.lang':      'Language',
            'step.welcome':   'Welcome',
            'step.folder':    'Folder',
            'step.keys':      'API keys',
            'step.install':   'Install',
            'lang.title':     'Choose your language',
            'lang.continue':  'Continue',
            'welcome.title':  'Welcome to SynergyAI Studio',
            'welcome.intro':  'A few quick steps and you are ready.',
            'welcome.b1':     'Pick a root folder where Synergy will read and write files.',
            'welcome.b2':     'Install Synergy as a local app on your device (optional).',
            'welcome.next':   'Get started',
            'folder.title':   'Choose a root folder',
            'folder.desc':    'This folder on your computer holds the Python runner that runs compiled workflows, the compiled programs themselves, and the files your workflows read and write. The app cannot reach any other folder on your disk.',
            'folder.pick':    'Choose folder…',
            'folder.change':  'Change folder…',
            'folder.runnerOk':      'One step left — run this in {shell}:',
            'folder.shellWindows':  'PowerShell (not WSL)',
            'folder.shellOther':    'a terminal',
            'folder.pathAsk':      'Python runner installed in this folder. One step left: your browser does not tell us where this folder is on your computer, so enter its full path and we build the command to run.',
            'folder.pathTipWindows': 'In File Explorer, right-click the folder “{name}” and choose “Copy as path” (on Windows 10, hold Shift while you right-click). Paste it here.',
            'folder.pathTipMac':   'In Finder, hold the Control key and click the folder “{name}”. Still holding Control, also press the Option (⌥) key: “Copy” changes to “Copy “{name}” as Pathname”. Select it, then paste it here. Or choose “New Terminal at Folder”, type pwd | pbcopy and press Return: the path is copied, paste it here.',
            'folder.pathTipOther': 'Copy the full path of the folder “{name}” from your file manager (or run pwd in a terminal inside it) and paste it here.',
            'folder.pathUse':      'Build command',
            'folder.pathChange':   'Change path',
            'folder.pathErrAbsolute': 'Enter the full path, starting with {start}',
            'folder.pathErrName':  'This path does not end with “{name}”, the folder you picked. Copy the path of that folder itself, not of a folder inside it.',
            'folder.runnerVenvNote':'Needed once, and it takes a few minutes. It needs Python 3.12 or 3.13 on this computer (python.org/downloads): the command finds it, and says so if it is missing. A browser cannot do this part.',
            'folder.runnerStartLater': 'The first time you run a compiled workflow, the editor gives you the command that starts the runner.',
            'folder.venvWaiting': 'Waiting for the command to finish… the wizard moves on by itself. If the terminal shows a message instead, it says what is missing: fix it and run the same command again.',
            'folder.venvReady':   '✓ Python environment ready',
            'folder.runnerCopy':    'Copy',
            'folder.runnerCopied':  'Copied',
            'folder.runnerPartial': 'Some files could not be written:',
            'folder.runnerFailed':  'Could not install the Python runner here. Compiled workflows will not run until it is installed; the workflow editor\'s Setup item explains how.',
            'folder.picked':  'Selected:',
            'folder.suspect': 'The folder “{name}” looks like a Python runner folder itself ({why}). The wizard always creates a “python” folder INSIDE the folder you choose, so this would give “{name}/python”. Choose the folder that contains it instead, usually “synergyAI”.',
            'folder.whyName': 'it is named “python”',
            'folder.whyVenv': 'it already has a .venv',
            'folder.whyMain': 'it already has a main.py',
            'folder.pickOther': 'Choose another folder…',
            'folder.useAnyway': 'Use this folder anyway',
            'folder.unsup':   "Your browser doesn't support folder selection. Try Chrome or Edge.",
            'folder.next':    'Next',
            'install.title':  'Install Synergy as a local app',
            'install.desc':   'Optional. Launch from your dock or Start menu — and the folder permission persists across sessions. You can skip this and keep using Synergy in the browser.',
            'install.skip':   'Skip for now',
            'install.note':   'On first launch in the installed app, your browser will ask once to confirm folder access. Please choose "Allow on every visit".',
            'install.btn':    'Install app',
            'install.already':'✓ Already installed',
            'install.iosTitle':'To install on iOS',
            'install.iosStep1':'Tap the Share button',
            'install.iosStep2':"Choose 'Add to Home Screen'",
            'install.done':   'Done',
            'keys.title':     'Add your AI provider keys',
            'keys.intro':     'Add a key for each provider you want to use. You can skip this and add them later in Settings.',
            'keys.where':     'Keys are stored in your own database and never leave this machine.',
            'keys.skip':      'Skip for now',
            'keys.save':      'Save and continue',
            'keys.saved':     'Saved.',
            'keys.failed':    'Could not save those keys — you can add them later in Settings.',
            'keys.endpoint':  'Endpoint (optional)',
            'keys.endpointHint': 'The field under each key is optional: enter your own entry point (for example a gateway serving several providers) to replace the vendor link shown.',
            'keys.badEndpoint': 'An endpoint must start with http:// or https://.',
            "copilot.choiceTitle": "How should SynergyAI reach AI models?",
            "copilot.keys": "My own provider keys",
            "copilot.copilot": "GitHub Copilot",
            "copilot.connect": "Connect GitHub Copilot",
            "copilot.enterCode": "Enter the code {code} at {link}",
            "copilot.copyCode": "Copy the code",
            "copilot.codeCopied": "Copied",
            "copilot.connected": "Connected as {login} · {n} models",
            "copilot.pasteToken": "Or paste a fine-grained token with “Copilot Requests”",
            "copilot.signInNote": "GitHub's own Copilot sign-in",
            "copilot.waiting": "Waiting for GitHub…",
            "copilot.codeExpired": "The code expired. Connect again.",
            "copilot.notConnected": "Not connected",
            "copilot.needsConnect": "Connect GitHub Copilot: until then, every model call is refused.",
            "copilot.disconnect": "Disconnect",
            "copilot.showToken": "Show token",
            "copilot.hideToken": "Hide token",
            "copilot.optional": "(optional)",
            "copilot.mandatory": "(mandatory)",
            "copilot.defaultModel": "Default Copilot model",
            "copilot.modelsAfterConnect": "Connect GitHub Copilot to list your plan's models.",
            "copilot.save": "Save",
            "copilot.saved": "Saved.",
            "copilot.saveFailed": "Could not save: {error}",
            "copilot.notAvailable": "GitHub Copilot is available in the individual edition.",
            'back':           'Back',
            'close':          'Close',
            'cancel':         'Cancel',
            'testBanner':     'Test mode — wizard shown every visit for iteration.'
        },
        fr: {
            'welcome.what':   'SynergyAI Studio est un outil de développement pour créer des agents d\'IA et le travail qu\'ils accomplissent ensemble. Il fonctionne avec les grands fournisseurs d\'IA, pour que chaque étape utilise le modèle qui lui convient le mieux.',
            'welcome.engine': 'Au cœur du studio, un puissant moteur de workflows : concevez sur un canevas des workflows en plusieurs étapes, où des agents utilisent des outils, cherchent sur le web, lisent vos fichiers et se transmettent le travail. Compilez ensuite n\'importe quel workflow en un programme Python autonome pour LangGraph, Google ADK, Microsoft Agent Framework ou NVIDIA OO Agents, et exécutez-le sur votre machine.',
            'welcome.skills': 'Les skills transforment vos procédures en étapes intelligentes et réutilisables que les agents suivent. Des fonctions avancées les maintiennent au point : l\'auto-réparation diagnostique un skill à partir de ses traces et le corrige pour vous.',
            'welcome.bkeys':  "Ajouter vos propres clés de fournisseur IA — aucune n'est fournie avec l'application.",
            'step.lang':      'Langue',
            'step.welcome':   'Bienvenue',
            'step.folder':    'Dossier',
            'step.keys':      'Clés API',
            'step.install':   'Installation',
            'lang.title':     'Choisissez votre langue',
            'lang.continue':  'Continuer',
            'welcome.title':  'Bienvenue sur SynergyAI Studio',
            'welcome.intro':  'Quelques étapes rapides et tout est prêt.',
            'welcome.b1':     'Choisir un dossier racine où Synergy lira et écrira des fichiers.',
            'welcome.b2':     'Installer Synergy comme une application locale sur votre appareil (facultatif).',
            'welcome.next':   'Commencer',
            'folder.title':   'Choisir un dossier racine',
            'folder.desc':    'Ce dossier sur votre ordinateur contient le runner Python qui exécute les workflows compilés, les programmes compilés eux-mêmes et les fichiers que vos workflows lisent et écrivent. L\'application ne peut accéder à aucun autre dossier de votre disque.',
            'folder.pick':    'Choisir un dossier…',
            'folder.change':  'Changer de dossier…',
            'folder.runnerOk':      'Une étape reste — exécutez ceci dans {shell} :',
            'folder.shellWindows':  'PowerShell (pas WSL)',
            'folder.shellOther':    'un terminal',
            'folder.pathAsk':      'Runner Python installé dans ce dossier. Une étape reste : votre navigateur ne nous dit pas où se trouve ce dossier sur votre ordinateur. Saisissez son chemin complet et nous construisons la commande à exécuter.',
            'folder.pathTipWindows': 'Dans l\'Explorateur de fichiers, faites un clic droit sur le dossier « {name} » et choisissez « Copier en tant que chemin d\'accès » (sous Windows 10, maintenez Maj pendant le clic droit). Collez-le ici.',
            'folder.pathTipMac':   'Dans le Finder, maintenez la touche Contrôle et cliquez sur le dossier « {name} ». Sans relâcher Contrôle, appuyez aussi sur la touche Option (⌥) : « Copier » devient « Copier « {name} » en tant que nom de chemin ». Sélectionnez-le, puis collez-le ici. Ou choisissez « Nouveau terminal au dossier », tapez pwd | pbcopy et appuyez sur Retour : le chemin est copié, collez-le ici.',
            'folder.pathTipOther': 'Copiez le chemin complet du dossier « {name} » depuis votre gestionnaire de fichiers (ou lancez pwd dans un terminal ouvert dans ce dossier) et collez-le ici.',
            'folder.pathUse':      'Construire la commande',
            'folder.pathChange':   'Changer le chemin',
            'folder.pathErrAbsolute': 'Saisissez le chemin complet, commençant par {start}',
            'folder.pathErrName':  'Ce chemin ne se termine pas par « {name} », le dossier choisi. Copiez le chemin de ce dossier lui-même, pas d\'un dossier qu\'il contient.',
            'folder.runnerVenvNote':'Une seule fois, et cela prend quelques minutes. Il faut Python 3.12 ou 3.13 sur cet ordinateur (python.org/downloads) : la commande le trouve, et le dit s\'il manque. Un navigateur ne peut pas faire cette partie.',
            'folder.runnerStartLater': 'La première fois que vous exécutez un workflow compilé, l\'éditeur vous donne la commande qui démarre le runner.',
            'folder.venvWaiting': 'En attente de la fin de la commande… l\'assistant passera à la suite tout seul. Si le terminal affiche plutôt un message, il dit ce qui manque : corrigez-le et relancez la même commande.',
            'folder.venvReady':   '✓ Environnement Python prêt',
            'folder.runnerCopy':    'Copier',
            'folder.runnerCopied':  'Copié',
            'folder.runnerPartial': 'Certains fichiers n\'ont pas pu être écrits :',
            'folder.runnerFailed':  'Impossible d\'installer le runner Python ici. Les workflows compilés ne fonctionneront pas tant qu\'il n\'est pas installé ; voir Setup dans l\'éditeur de workflow.',
            'folder.picked':  'Sélectionné :',
            'folder.suspect': 'Le dossier « {name} » ressemble lui-même à un dossier de runner Python ({why}). L\'assistant crée toujours un dossier « python » DANS le dossier choisi, ce qui donnerait « {name}/python ». Choisissez plutôt le dossier qui le contient, en général « synergyAI ».',
            'folder.whyName': 'il s\'appelle « python »',
            'folder.whyVenv': 'il contient déjà un .venv',
            'folder.whyMain': 'il contient déjà un main.py',
            'folder.pickOther': 'Choisir un autre dossier…',
            'folder.useAnyway': 'Utiliser ce dossier quand même',
            'folder.unsup':   "Votre navigateur ne prend pas en charge la sélection de dossier. Essayez Chrome ou Edge.",
            'folder.next':    'Suivant',
            'install.title':  "Installer Synergy comme application locale",
            'install.desc':   "Facultatif. Lancez-la depuis votre dock ou menu Démarrer — et l'accès au dossier sera conservé entre les sessions. Vous pouvez passer cette étape et continuer dans le navigateur.",
            'install.skip':   'Passer pour l\'instant',
            'install.note':   "Au premier lancement de l'application installée, le navigateur demandera une fois de confirmer l'accès au dossier. Choisissez « Autoriser à chaque visite ».",
            'install.btn':    "Installer l'application",
            'install.already':'✓ Déjà installée',
            'install.iosTitle':'Pour installer sur iOS',
            'install.iosStep1':'Appuyez sur le bouton Partager',
            'install.iosStep2':"Choisissez « Sur l'écran d'accueil »",
            'install.done':   'Terminé',
            'keys.title':     'Ajoutez vos clés de fournisseur IA',
            'keys.intro':     'Ajoutez une clé pour chaque fournisseur que vous souhaitez utiliser. Vous pouvez passer cette étape et les ajouter plus tard dans les Paramètres.',
            'keys.where':     'Les clés sont enregistrées dans votre propre base de données et ne quittent jamais cette machine.',
            'keys.skip':      'Passer pour l\'instant',
            'keys.save':      'Enregistrer et continuer',
            'keys.saved':     'Enregistré.',
            'keys.failed':    'Impossible d\'enregistrer ces clés — vous pourrez les ajouter plus tard dans les Paramètres.',
            'keys.endpoint':  'Point d\'accès (facultatif)',
            'keys.endpointHint': 'Le champ sous chaque clé est facultatif : saisissez votre propre point d\'entrée (par exemple une passerelle desservant plusieurs fournisseurs) pour remplacer le lien du fournisseur affiché.',
            'keys.badEndpoint': 'Un point d\'accès doit commencer par http:// ou https://.',
            "copilot.choiceTitle": "Comment SynergyAI doit-il accéder aux modèles d'IA ?",
            "copilot.keys": "Mes propres clés de fournisseur",
            "copilot.copilot": "GitHub Copilot",
            "copilot.connect": "Connecter GitHub Copilot",
            "copilot.enterCode": "Saisissez le code {code} sur {link}",
            "copilot.copyCode": "Copier le code",
            "copilot.codeCopied": "Copié",
            "copilot.connected": "Connecté en tant que {login} · {n} modèles",
            "copilot.pasteToken": "Ou collez un jeton à granularité fine avec « Copilot Requests »",
            "copilot.signInNote": "La connexion Copilot de GitHub",
            "copilot.waiting": "En attente de GitHub…",
            "copilot.codeExpired": "Le code a expiré. Connectez-vous de nouveau.",
            "copilot.notConnected": "Non connecté",
            "copilot.needsConnect": "Connectez GitHub Copilot : d'ici là, chaque appel de modèle est refusé.",
            "copilot.disconnect": "Déconnecter",
            "copilot.showToken": "Afficher le jeton",
            "copilot.hideToken": "Masquer le jeton",
            "copilot.optional": "(facultatif)",
            "copilot.mandatory": "(obligatoire)",
            "copilot.defaultModel": "Modèle Copilot par défaut",
            "copilot.modelsAfterConnect": "Connectez GitHub Copilot pour lister les modèles de votre forfait.",
            "copilot.save": "Enregistrer",
            "copilot.saved": "Enregistré.",
            "copilot.saveFailed": "Impossible d'enregistrer : {error}",
            "copilot.notAvailable": "GitHub Copilot est offert dans l'édition individuelle.",
            'back':           'Retour',
            'close':          'Fermer',
            'cancel':         'Annuler',
            'testBanner':     "Mode test — l'assistant s'affiche à chaque visite pour itération."
        },
        es: {
            'welcome.what':   'SynergyAI Studio es una herramienta de desarrollo para crear agentes de IA y el trabajo que realizan juntos. Funciona con los principales proveedores de IA, para que cada paso use el modelo que mejor le convenga.',
            'welcome.engine': 'En su núcleo hay un potente motor de flujos de trabajo: diseña en un lienzo flujos de varios pasos, donde los agentes usan herramientas, buscan en la web, leen tus archivos y se pasan el trabajo entre sí. Después compila cualquier flujo en un programa Python independiente para LangGraph, Google ADK, Microsoft Agent Framework o NVIDIA OO Agents, y ejecútalo en tu propia máquina.',
            'welcome.skills': 'Los skills convierten tus procedimientos en pasos inteligentes y reutilizables que los agentes siguen. Funciones avanzadas los mantienen a punto: la autorreparación diagnostica un skill a partir de sus trazas y lo corrige por ti.',
            'welcome.bkeys':  'Añadir tus propias claves de proveedor de IA: la aplicación no incluye ninguna.',
            'step.lang':      'Idioma',
            'step.welcome':   'Bienvenida',
            'step.folder':    'Carpeta',
            'step.keys':      'Claves API',
            'step.install':   'Instalación',
            'lang.title':     'Elige tu idioma',
            'lang.continue':  'Continuar',
            'welcome.title':  'Bienvenido a SynergyAI Studio',
            'welcome.intro':  'Unos pocos pasos rápidos y estará listo.',
            'welcome.b1':     'Elegir una carpeta raíz donde Synergy leerá y escribirá archivos.',
            'welcome.b2':     'Instalar Synergy como una aplicación local en tu dispositivo (opcional).',
            'welcome.next':   'Empezar',
            'folder.title':   'Elige una carpeta raíz',
            'folder.desc':    'Esta carpeta de tu ordenador contiene el runner de Python que ejecuta los flujos compilados, los propios programas compilados y los archivos que tus flujos leen y escriben. La aplicación no puede acceder a ninguna otra carpeta de tu disco.',
            'folder.pick':    'Elegir carpeta…',
            'folder.change':  'Cambiar carpeta…',
            'folder.runnerOk':      'Queda un paso — ejecute esto en {shell}:',
            'folder.shellWindows':  'PowerShell (no WSL)',
            'folder.shellOther':    'un terminal',
            'folder.pathAsk':      'Runner de Python instalado en esta carpeta. Queda un paso: su navegador no nos dice dónde está esta carpeta en su equipo. Escriba su ruta completa y crearemos el comando a ejecutar.',
            'folder.pathTipWindows': 'En el Explorador de archivos, haga clic derecho en la carpeta “{name}” y elija “Copiar como ruta de acceso” (en Windows 10, mantenga Mayús al hacer clic derecho). Péguela aquí.',
            'folder.pathTipMac':   'En el Finder, mantenga pulsada la tecla Control y haga clic en la carpeta “{name}”. Sin soltar Control, pulse también la tecla Opción (⌥): “Copiar” cambia a “Copiar “{name}” como nombre de ruta”. Selecciónelo y péguela aquí. O elija “Nuevo terminal en la carpeta”, escriba pwd | pbcopy y pulse Retorno: la ruta queda copiada, péguela aquí.',
            'folder.pathTipOther': 'Copie la ruta completa de la carpeta “{name}” desde su gestor de archivos (o ejecute pwd en un terminal dentro de ella) y péguela aquí.',
            'folder.pathUse':      'Crear comando',
            'folder.pathChange':   'Cambiar ruta',
            'folder.pathErrAbsolute': 'Escriba la ruta completa, empezando por {start}',
            'folder.pathErrName':  'Esta ruta no termina en “{name}”, la carpeta elegida. Copie la ruta de esa carpeta, no de una carpeta dentro de ella.',
            'folder.runnerVenvNote':'Solo una vez, y tarda unos minutos. Necesita Python 3.12 o 3.13 en este ordenador (python.org/downloads): el comando lo encuentra, y lo indica si falta. Un navegador no puede hacer esta parte.',
            'folder.runnerStartLater': 'La primera vez que ejecute un workflow compilado, el editor le da el comando que inicia el runner.',
            'folder.venvWaiting': 'Esperando a que termine el comando… el asistente pasará al siguiente paso solo. Si la terminal muestra un mensaje, indica lo que falta: corríjalo y vuelva a ejecutar el mismo comando.',
            'folder.venvReady':   '✓ Entorno de Python listo',
            'folder.runnerCopy':    'Copiar',
            'folder.runnerCopied':  'Copiado',
            'folder.runnerPartial': 'No se pudieron escribir algunos archivos:',
            'folder.runnerFailed':  'No se pudo instalar el runner de Python aquí. Los flujos compilados no se ejecutarán hasta instalarlo; vea Setup en el editor de flujos.',
            'folder.picked':  'Seleccionada:',
            'folder.suspect': 'La carpeta «{name}» parece ser ella misma una carpeta de runner de Python ({why}). El asistente siempre crea una carpeta «python» DENTRO de la carpeta elegida, lo que daría «{name}/python». Elige mejor la carpeta que la contiene, normalmente «synergyAI».',
            'folder.whyName': 'se llama «python»',
            'folder.whyVenv': 'ya tiene un .venv',
            'folder.whyMain': 'ya tiene un main.py',
            'folder.pickOther': 'Elegir otra carpeta…',
            'folder.useAnyway': 'Usar esta carpeta de todos modos',
            'folder.unsup':   'Tu navegador no permite seleccionar carpetas. Prueba Chrome o Edge.',
            'folder.next':    'Siguiente',
            'install.title':  'Instalar Synergy como aplicación local',
            'install.desc':   'Opcional. Lánzala desde tu dock o menú Inicio, y el permiso de la carpeta se mantendrá entre sesiones. Puedes omitir este paso y seguir usando Synergy en el navegador.',
            'install.skip':   'Omitir por ahora',
            'install.note':   'Al abrir la app instalada por primera vez, el navegador pedirá confirmar el acceso a la carpeta una vez. Elige «Permitir en cada visita».',
            'install.btn':    'Instalar app',
            'install.already':'✓ Ya está instalada',
            'install.iosTitle':'Para instalar en iOS',
            'install.iosStep1':'Toca el botón Compartir',
            'install.iosStep2':'Selecciona «Añadir a pantalla de inicio»',
            'install.done':   'Listo',
            'keys.title':     'Añade tus claves de proveedor de IA',
            'keys.intro':     'Añade una clave para cada proveedor que quieras usar. Puedes omitir este paso y añadirlas más tarde en Ajustes.',
            'keys.where':     'Las claves se guardan en tu propia base de datos y nunca salen de esta máquina.',
            'keys.skip':      'Omitir por ahora',
            'keys.save':      'Guardar y continuar',
            'keys.saved':     'Guardado.',
            'keys.failed':    'No se pudieron guardar esas claves — puedes añadirlas más tarde en Ajustes.',
            'keys.endpoint':  'Endpoint (opcional)',
            'keys.endpointHint': 'El campo bajo cada clave es opcional: introduce tu propio punto de entrada (por ejemplo, una pasarela que sirve a varios proveedores) para reemplazar el enlace del proveedor mostrado.',
            'keys.badEndpoint': 'Un endpoint debe empezar por http:// o https://.',
            "copilot.choiceTitle": "¿Cómo debe SynergyAI acceder a los modelos de IA?",
            "copilot.keys": "Mis propias claves de proveedor",
            "copilot.copilot": "GitHub Copilot",
            "copilot.connect": "Conectar GitHub Copilot",
            "copilot.enterCode": "Introduce el código {code} en {link}",
            "copilot.copyCode": "Copiar el código",
            "copilot.codeCopied": "Copiado",
            "copilot.connected": "Conectado como {login} · {n} modelos",
            "copilot.pasteToken": "O pega un token de granularidad fina con «Copilot Requests»",
            "copilot.signInNote": "El inicio de sesión de Copilot de GitHub",
            "copilot.waiting": "Esperando a GitHub…",
            "copilot.codeExpired": "El código caducó. Vuelve a conectar.",
            "copilot.notConnected": "No conectado",
            "copilot.needsConnect": "Conecta GitHub Copilot: hasta entonces, se rechaza toda llamada a un modelo.",
            "copilot.disconnect": "Desconectar",
            "copilot.showToken": "Mostrar el token",
            "copilot.hideToken": "Ocultar el token",
            "copilot.optional": "(opcional)",
            "copilot.mandatory": "(obligatorio)",
            "copilot.defaultModel": "Modelo de Copilot predeterminado",
            "copilot.modelsAfterConnect": "Conecta GitHub Copilot para ver los modelos de tu plan.",
            "copilot.save": "Guardar",
            "copilot.saved": "Guardado.",
            "copilot.saveFailed": "No se pudo guardar: {error}",
            "copilot.notAvailable": "GitHub Copilot está disponible en la edición individual.",
            'back':           'Atrás',
            'close':          'Cerrar',
            'cancel':         'Cancelar',
            'testBanner':     'Modo de prueba: el asistente se muestra en cada visita para iterar.'
        }
    };

    let currentLang = 'en';
    function t(key) {
        return (STRINGS[currentLang] && STRINGS[currentLang][key]) || STRINGS.en[key] || key;
    }
    function loadStoredLang() {
        try {
            const saved = window.localStorage.getItem(LANG_KEY);
            if (saved && STRINGS[saved]) currentLang = saved;
        } catch {}
    }
    function setLang(lang) {
        if (!STRINGS[lang]) return;
        currentLang = lang;
        try { window.localStorage.setItem(LANG_KEY, lang); } catch {}
        // Hand off to the app's i18n manager if present.
        if (window.i18n && typeof window.i18n.setLanguage === 'function') {
            try { window.i18n.setLanguage(lang); } catch {}
        }
    }

    // ---- IndexedDB: persist FileSystemDirectoryHandle -------------
    function openHandleDB() {
        return new Promise((resolve, reject) => {
            const req = window.indexedDB.open(HANDLE_DB, 1);
            req.onupgradeneeded = () => req.result.createObjectStore(HANDLE_STORE);
            req.onsuccess = () => resolve(req.result);
            req.onerror   = () => reject(req.error);
        });
    }
    async function saveRootHandle(handle) {
        const db = await openHandleDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(HANDLE_STORE, 'readwrite');
            tx.objectStore(HANDLE_STORE).put(handle, HANDLE_KEY);
            tx.oncomplete = () => resolve();
            tx.onerror    = () => reject(tx.error);
        });
    }
    async function loadRootHandle() {
        const db = await openHandleDB();
        return new Promise((resolve, reject) => {
            const tx  = db.transaction(HANDLE_STORE, 'readonly');
            const req = tx.objectStore(HANDLE_STORE).get(HANDLE_KEY);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror   = () => reject(req.error);
        });
    }
    // Expose for the rest of the app to consume on boot.
    window.UniversalFSWizard = window.UniversalFSWizard || {};
    window.UniversalFSWizard.loadRootHandle = loadRootHandle;
    window.UniversalFSWizard.saveRootHandle = saveRootHandle;

    // ---- capability detection -------------------------------------
    const isInstalled = () => {
        if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) return true;
        if (window.navigator.standalone === true) return true;
        return false;
    };
    const isIOSSafari = () => {
        const ua = window.navigator.userAgent;
        const isIOS    = /iPad|iPhone|iPod/.test(ua);
        const isSafari = /^((?!chrome|android|crios|fxios).)*safari/i.test(ua);
        return isIOS && isSafari;
    };
    const isFSASupported = () => 'showDirectoryPicker' in window;

    // ---- snooze ---------------------------------------------------
    // In a self-hosted edition this overlay is not an install nag — it is the
    // ONLY onboarding there is: it grants the local folder, installs the Python
    // runner, and collects the user's own provider keys. Without it the app is
    // unusable, so the install-prompt heuristics must not hide it. A 7-day
    // snooze from a casual dismissal, or an already-installed PWA, would leave
    // a first-time user staring at an app they cannot configure.
    //
    // Only an explicit "don't show me again" still suppresses it, and Settings
    // can re-open it from there.
    const isOnboardingEdition = () =>
        !!(window.APP_CONFIG && window.APP_CONFIG.GPT_EDITION);

    const isSnoozed = () => {
        if (TEST_MODE) return false;
        try {
            if (window.localStorage.getItem(NEVER_KEY) === '1') return true;
            if (isOnboardingEdition()) return false;
            const ts = parseInt(window.localStorage.getItem(SNOOZE_KEY) || '0', 10);
            return ts > 0 && (Date.now() - ts) < SNOOZE_MS;
        } catch { return false; }
    };
    const setSnoozed = () => {
        if (TEST_MODE) return;
        try { window.localStorage.setItem(SNOOZE_KEY, String(Date.now())); } catch {}
    };
    // Permanently mark the wizard as seen so it never auto-shows again. Called
    // when the user finishes or dismisses the wizard, so it appears only on the
    // first run (per browser) and never afterwards.
    const dismissForever = () => {
        try { window.localStorage.setItem(NEVER_KEY, '1'); } catch {}
    };

    // ---- listeners ------------------------------------------------
    let deferredPrompt = null;
    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredPrompt = e;
        // If the wizard is already on the install step, refresh so the
        // install button enables.
        if (document.getElementById('pwa-install-overlay') && wizardState.step === 'install') {
            render();
        }
    });
    window.addEventListener('appinstalled', () => {
        deferredPrompt = null;
        document.getElementById('pwa-install-overlay')?.remove();
    });

    // ---- wizard state + rendering ---------------------------------
    let wizardState = { step: 'lang', rootHandle: null, rootName: null, runner: null };
    let abortCtl = null;

    function buildShell() {
        const existing = document.getElementById('pwa-install-overlay');
        if (existing) return existing;

        const overlay = document.createElement('div');
        overlay.id = 'pwa-install-overlay';
        overlay.className = 'fixed inset-0 z-[1000] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm';
        // Two columns, modelled on video-edit's first-run wizard: the flow on
        // the left, artwork on the right that drops away on narrow screens.
        // min-h keeps the card from resizing as steps change length, which
        // otherwise makes the whole dialog jump on every Next.
        overlay.innerHTML = `
            <div class="bg-zinc-800 rounded-2xl shadow-2xl max-w-5xl w-full overflow-hidden text-gray-200">
                <div class="px-7 pt-6" data-pwa-steps></div>
                <div class="flex gap-7 px-7 pt-6 pb-7 min-h-[24rem]">
                    <div class="flex-1 min-w-0 flex flex-col" data-pwa-content></div>
                    <div class="hidden md:flex w-[38%] items-center" aria-hidden="true">
                        <img src="assets/images/wizard_illustration.png" alt=""
                             class="w-full rounded-xl shadow-lg">
                    </div>
                </div>
                ${TEST_MODE ? '<p class="text-[10px] text-gray-500 pb-4 text-center" data-pwa-testbanner></p>' : ''}
            </div>
        `;
        document.body.appendChild(overlay);

        // No close on a backdrop click: a stray click -- say, while switching
        // to Finder or Explorer to copy the folder's path -- threw away the
        // whole setup. Leaving is the Cancel button in the header.

        return overlay;
    }

    // The ordered flow, so the step strip and the strip alone decides what the
    // user is told the sequence is. `keys` only exists in a self-hosted
    // edition — hosted users rent LLM time and have no keys to enter.
    const stepOrder = () =>
        SHOW_KEYS_STEP
            ? ['lang', 'welcome', 'folder', 'keys', 'install']
            : ['lang', 'welcome', 'folder', 'install'];

    // A progress strip: one tab per step, underlined. Without it the wizard
    // gives no sense of how long it is or how far in you are — the single
    // biggest thing video-edit's version has that ours did not.
    function renderSteps() {
        const order = stepOrder();
        const at    = order.indexOf(wizardState.step);

        // Numbered, like video-edit's: "1. Welcome   2. Local storage   …".
        // The number is what tells someone how long the flow is before they
        // commit to starting it; an unnumbered strip does not.
        return `<div class="flex">` + order.map((s, i) => {
            const state = i === at
                ? 'text-white border-blue-500'
                : (i < at ? 'text-blue-300 border-blue-900' : 'text-gray-500 border-zinc-700');
            return `<span class="flex-1 text-center text-xs pb-2.5 border-b-2 ${state}">
                        ${i + 1}. ${esc(t('step.' + s))}
                    </span>`;
        }).join('') + `</div>`;
    }

    // While the venv command is on screen, look for the marker its last step
    // writes (through the folder handle -- the typed path is only for the
    // command) and move on to the next step once it is there.
    let venvTimer = null;
    function syncVenvWatch(commandShown) {
        if (!commandShown || wizardState.venvReady) {
            clearInterval(venvTimer); venvTimer = null;
            return;
        }
        if (venvTimer) return;
        venvTimer = setInterval(async () => {
            const root = wizardState.rootHandle;
            const overlayOpen = !!document.getElementById('pwa-install-overlay');
            if (!overlayOpen || wizardState.step !== 'folder' || !root) {
                clearInterval(venvTimer); venvTimer = null;
                return;
            }
            const parts = window.localFs.runnerShell.readyMarkerPath.split('/');
            const file = parts.pop();
            let found = false;
            try {
                let h = root;
                for (const d of parts) h = await h.getDirectoryHandle(d);
                await h.getFileHandle(file);
                found = true;
            } catch (e) { /* not there yet */ }
            if (!found) return;
            clearInterval(venvTimer); venvTimer = null;
            wizardState.venvReady = true;
            render();
            setTimeout(() => {
                if (wizardState.step === 'folder') { wizardState.step = SHOW_KEYS_STEP ? 'keys' : 'install'; render(); }
            }, 1200);
        }, 2000);
    }

    function render() {
        const overlay = buildShell();
        const card    = overlay.querySelector('[data-pwa-content]');
        if (!card) return;

        const strip = overlay.querySelector('[data-pwa-steps]');
        if (strip) strip.innerHTML = renderSteps();

        const step = wizardState.step;
        if      (step === 'lang')    card.innerHTML = renderLang();
        else if (step === 'welcome') card.innerHTML = renderWelcome();
        else if (step === 'folder')  card.innerHTML = renderFolder();
        else if (step === 'keys')  { card.innerHTML = renderKeys(); mountCopilotChoice(card); }
        else if (step === 'install') card.innerHTML = renderInstall();

        const banner = overlay.querySelector('[data-pwa-testbanner]');
        if (banner) banner.textContent = t('testBanner');

        syncVenvWatch(!!card.querySelector('[data-pwa-action="copy-cmd"]'));

        // Re-bind delegated click via a fresh AbortController so we never stack listeners.
        abortCtl?.abort();
        abortCtl = new AbortController();
        card.addEventListener('click', handleAction, { signal: abortCtl.signal });
        card.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && e.target.matches('[data-pwa-path]')) {
                e.preventDefault();
                card.querySelector('[data-pwa-action="set-path"]')?.click();
            }
        }, { signal: abortCtl.signal });
    }

    function header(titleKey) {
        return `
            <div class="flex items-start gap-4 mb-4">
                <img src="assets/images/icon-192.png" alt="" class="w-14 h-14 rounded-xl shadow-sm flex-shrink-0" />
                <div class="flex-1 min-w-0">
                    <h2 class="text-lg font-semibold text-gray-100">${esc(t(titleKey))}</h2>
                </div>
            </div>
        `;
    }

    // Leaving the wizard: bottom right, beside the step's main button, as in
    // any dialog. Same effect the header's close (✕) used to have.
    function cancelBtn() {
        return `<button data-pwa-action="close"
                    class="px-4 py-2 text-sm font-medium text-gray-300 bg-zinc-700/60 hover:bg-zinc-700 rounded-md transition">
                    ${esc(t('cancel'))}
                </button>`;
    }

    function renderLang() {
        const opts = [
            { code: 'en', label: 'English' },
            { code: 'fr', label: 'Français' },
            { code: 'es', label: 'Español' }
        ];
        const buttons = opts.map(o => `
            <button data-pwa-action="lang" data-lang="${o.code}"
                class="w-full text-left px-4 py-3 text-sm font-medium border rounded-md transition
                       ${currentLang === o.code ? 'border-blue-500 bg-blue-500/15 text-blue-100' : 'border-zinc-700 hover:bg-zinc-700 text-gray-100'}">
                ${esc(o.label)}
            </button>
        `).join('');

        return `
            ${header('lang.title')}
            <div class="space-y-2 mb-5">${buttons}</div>
            <div class="flex justify-end gap-2">
                ${cancelBtn()}
                <button data-pwa-action="next" data-from="lang"
                    class="px-4 py-2 text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white rounded-md transition">
                    ${esc(t('lang.continue'))}
                </button>
            </div>
        `;
    }

    function renderWelcome() {
        const num = (n) => `<span class="flex-shrink-0 w-6 h-6 rounded-full bg-blue-600 text-white text-xs font-semibold flex items-center justify-center mt-0.5">${n}</span>`;
        return `
            ${header('welcome.title')}

            <p class="text-sm text-gray-300 leading-relaxed mb-3">${esc(t('welcome.what'))}</p>
            <p class="text-sm text-gray-400 leading-relaxed mb-3">${esc(t('welcome.engine'))}</p>
            <p class="text-sm text-gray-400 leading-relaxed mb-5">${esc(t('welcome.skills'))}</p>

            <p class="text-sm text-gray-300 mb-2">${esc(t('welcome.intro'))}</p>
            <ol class="space-y-2 text-sm text-gray-300 mb-5">
                <li class="flex items-start gap-3">${num(1)}<span>${esc(t('welcome.b1'))}</span></li>
                ${SHOW_KEYS_STEP ? `<li class="flex items-start gap-3">${num(2)}<span>${esc(t('welcome.bkeys'))}</span></li>` : ''}
                <li class="flex items-start gap-3">${num(SHOW_KEYS_STEP ? 3 : 2)}<span>${esc(t('welcome.b2'))}</span></li>
            </ol>
            <div class="flex justify-between">
                <button data-pwa-action="back" data-from="welcome"
                    class="px-4 py-2 text-sm font-medium text-gray-300 bg-zinc-700/60 hover:bg-zinc-700 rounded-md transition">
                    ${esc(t('back'))}
                </button>
                <div class="flex gap-2">
                ${cancelBtn()}
                <button data-pwa-action="next" data-from="welcome"
                    class="px-4 py-2 text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white rounded-md transition">
                    ${esc(t('welcome.next'))}
                </button>
                </div>
            </div>
        `;
    }

    /**
     * The one command the user still has to run, made self-locating.
     *
     * It used to be a bare `cd python && …`, which assumes the terminal is
     * already inside the granted folder. A terminal opens in the home folder,
     * so the paste failed with "no such file or directory" and the wizard
     * looked broken when the install had in fact succeeded.
     *
     * The File System Access API withholds the folder's absolute path, and
     * searching the home folder for it by name missed folders on another
     * drive or outside home ("cannot find C:\python"). So the wizard asks the
     * user for the path first (renderRunnerStatus) and the command cds
     * straight there; localFs.runnerShell also picks PowerShell on Windows.
     */
    function venvCommand(folderName) {
        const sh = window.localFs.runnerShell;
        return sh.then(sh.cd(folderName), sh.guarded(wizardState.folderId, sh.venvSetup()));
    }

    /**
     * What happened to the Python runner install, in one line.
     *
     * Reported rather than silent because the remaining step is manual: the
     * browser can write the runner's files but cannot create a virtualenv, so
     * the user has to run one command before a compiled workflow will run. A
     * wizard that says nothing here leaves them to discover that at the first
     * failed Run.
     */
    function renderRunnerStatus() {
        const r = wizardState.runner;
        if (!r) return '';
        if (r.error || !r.written.length) {
            return `
                <div class="mt-3 rounded border-l-4 border-yellow-500 bg-yellow-50 p-2 text-base text-yellow-900">
                    ${esc(t('folder.runnerFailed'))}${r.error ? ` (${esc(r.error)})` : ''}
                </div>`;
        }
        const partial = r.skipped.length
            ? `<div class="mt-1 text-base text-yellow-800">${esc(t('folder.runnerPartial'))} ${esc(r.skipped.join(', '))}</div>`
            : '';
        const sh = window.localFs.runnerShell;
        const name = wizardState.rootName || 'synergyAI';
        const fill = (key, extra = {}) => Object.entries({ name, ...extra })
            .reduce((str, [k, v]) => str.split('{' + k + '}').join(v), t(key));
        const saved = sh.savedPath(name);
        if (!saved || wizardState.editPath) {
            const tip = sh.os === 'windows' ? 'folder.pathTipWindows' : sh.os === 'mac' ? 'folder.pathTipMac' : 'folder.pathTipOther';
            const example = sh.os === 'windows' ? `C:\\Users\\you\\Documents\\${name}`
                          : sh.os === 'mac' ? `/Users/you/Documents/${name}` : `/home/you/${name}`;
            const err = wizardState.pathError
                ? `<p class="mt-1 text-base text-red-700">${esc(fill(wizardState.pathError === 'name' ? 'folder.pathErrName' : 'folder.pathErrAbsolute',
                                                                { start: sh.windows ? 'C:\\' : '/' }))}</p>`
                : '';
            return `
            <div class="mt-3 rounded border-l-4 border-green-500 bg-green-50 p-2">
                <p class="text-base text-green-900">${esc(t('folder.pathAsk'))}</p>
                <p class="mt-1 text-base text-green-900">${esc(fill(tip))}</p>
                <div class="mt-1 flex items-start gap-2">
                    <input type="text" data-pwa-path value="${esc(wizardState.pathInput ?? saved ?? '')}" placeholder="${esc(example)}"
                        spellcheck="false" autocomplete="off"
                        class="flex-1 min-w-0 px-2 py-1 text-base font-mono text-black placeholder-gray-400 border border-green-500 rounded bg-white">
                    <button type="button" data-pwa-action="set-path"
                        class="flex-shrink-0 px-2 py-1 text-base font-medium text-white bg-green-700 hover:bg-green-800 rounded transition">
                        ${esc(t('folder.pathUse'))}
                    </button>
                </div>
                ${err}
                ${partial}
            </div>`;
        }
        const cmd = venvCommand(name);
        return `
            <div class="mt-3 rounded border-l-4 border-green-500 bg-green-50 p-2">
                <p class="text-base text-green-900">${esc(fill('folder.runnerOk', { shell: t(sh.windows ? 'folder.shellWindows' : 'folder.shellOther') }))}</p>
                <div class="mt-1 flex items-start gap-2">
                    <pre class="flex-1 min-w-0 bg-gray-900 text-green-200 text-base rounded p-2 select-all overflow-auto">${esc(cmd)}</pre>
                    <button type="button" data-pwa-action="copy-cmd" data-cmd="${esc(cmd)}"
                        class="flex-shrink-0 px-2 py-1 text-base font-medium text-green-900 bg-green-200 hover:bg-green-300 border border-green-500 rounded transition">
                        ${esc(t('folder.runnerCopy'))}
                    </button>
                </div>
                <p class="mt-1 text-base font-bold text-green-900">${esc(t(wizardState.venvReady ? 'folder.venvReady' : 'folder.venvWaiting'))}</p>
                <p class="mt-1 text-base text-green-900">${esc(t('folder.runnerVenvNote'))}
                    <button type="button" data-pwa-action="change-path" class="ml-1 underline">${esc(t('folder.pathChange'))}</button></p>
                <p class="mt-1 text-base text-green-900">${esc(t('folder.runnerStartLater'))}</p>
                ${partial}
            </div>`;
    }

    /** Why `handle` looks like a runner folder rather than its parent ([] = it doesn't). */
    async function runnerFolderReasons(handle) {
        const why = [];
        if (String(handle.name).toLowerCase() === 'python') why.push('folder.whyName');
        try {
            for await (const name of handle.keys()) {
                if (name === '.venv') why.push('folder.whyVenv');
                else if (name === 'main.py') why.push('folder.whyMain');
            }
        } catch (e) { /* unreadable: no evidence either way */ }
        return why;
    }

    function renderFolder() {
        const supported = isFSASupported();
        const picked    = wizardState.rootName;

        let body;
        if (!supported) {
            body = `
            <div class="bg-yellow-50 border border-yellow-200 rounded-lg p-3 mb-5 text-sm text-yellow-900">
                ${esc(t('folder.unsup'))}
            </div>
        `;
        } else if (wizardState.suspect) {
            const sus = wizardState.suspect;
            const msg = t('folder.suspect')
                .split('{name}').join(sus.handle.name)
                .split('{why}').join(sus.why.map(k => t(k)).join(', '));
            body = `
            <p class="text-sm text-gray-300 mb-4">${esc(t('folder.desc'))}</p>
            <div class="mb-5 rounded-lg border-l-4 border-yellow-500 bg-yellow-50 p-3">
                <p class="text-base font-bold text-yellow-900">${esc(msg)}</p>
                <div class="mt-3 flex flex-wrap gap-2">
                    <button type="button" data-pwa-action="pick-folder"
                        class="px-3 py-2 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md transition">
                        ${esc(t('folder.pickOther'))}
                    </button>
                    <button type="button" data-pwa-action="use-folder-anyway"
                        class="px-3 py-2 text-sm font-medium text-yellow-900 bg-white hover:bg-yellow-100 border border-yellow-500 rounded-md transition">
                        ${esc(t('folder.useAnyway'))}
                    </button>
                </div>
            </div>
        `;
        } else if (picked) {
            // Folder chosen: drop the picker zone, show the selection prominently.
            body = `
            <p class="text-sm text-gray-300 mb-4">${esc(t('folder.desc'))}</p>
            <div class="mb-5">
                <div class="flex items-center gap-3 px-4 py-4 border-2 border-blue-500 bg-blue-500/15 rounded-lg">
                    <svg class="w-8 h-8 text-blue-400 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/></svg>
                    <div class="flex-1 min-w-0">
                        <p class="text-[11px] font-semibold uppercase tracking-wide text-blue-400">${esc(t('folder.picked'))}</p>
                        <p class="text-lg font-semibold text-gray-100 truncate" title="${esc(picked)}">${esc(picked)}</p>
                    </div>
                    <svg class="w-6 h-6 text-green-500 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg>
                    <!-- A wrong pick is undone here: a button beside the selection, not a small link under it. -->
                    <button type="button" data-pwa-action="pick-folder"
                        class="flex-shrink-0 px-3 py-2 text-sm font-semibold text-white bg-zinc-700 hover:bg-zinc-600 border border-zinc-500 rounded-md transition">
                        ${esc(t('folder.change'))}
                    </button>
                </div>
                ${renderRunnerStatus()}
            </div>
        `;
        } else {
            body = `
            <p class="text-sm text-gray-300 mb-4">${esc(t('folder.desc'))}</p>
            <div class="mb-5">
                <button data-pwa-action="pick-folder"
                    class="w-full px-4 py-3 text-sm font-medium border-2 border-dashed border-zinc-600 hover:border-blue-500 hover:bg-blue-500/10 rounded-md transition text-gray-300">
                    ${esc(t('folder.pick'))}
                </button>
            </div>
        `;
        }

        const nextDisabled = supported && (!picked || !!wizardState.suspect);
        return `
            ${header('folder.title')}
            ${body}
            <div class="flex justify-between">
                <button data-pwa-action="back" data-from="folder"
                    class="px-4 py-2 text-sm font-medium text-gray-300 bg-zinc-700/60 hover:bg-zinc-700 rounded-md transition">
                    ${esc(t('back'))}
                </button>
                <div class="flex gap-2">
                ${cancelBtn()}
                <button data-pwa-action="next" data-from="folder"
                    class="px-4 py-2 text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white rounded-md transition disabled:opacity-50 disabled:cursor-not-allowed"
                    ${nextDisabled ? 'disabled' : ''}>
                    ${esc(t('folder.next'))}
                </button>
                </div>
            </div>
        `;
    }

    // The keys step starts with "How should SynergyAI reach AI models?" (copilot-access.js).
    // One block for the wizard's life: render() replaces the card, so it is re-mounted each time.
    let copilotBlock = null;
    function mountCopilotChoice(card) {
        const host = card.querySelector('[data-pwa-copilot]');
        if (!host || typeof window.CopilotAccessBlock !== 'function') return;
        const showKeys = (copilot) => {
            card.querySelector('[data-pwa-keyfields]')?.classList.toggle('hidden', copilot);
        };
        if (!copilotBlock) {
            copilotBlock = new window.CopilotAccessBlock({ t, theme: 'dark', onChoice: showKeys });
            copilotBlock.mount(host);
            copilotBlock.load();
        } else {
            copilotBlock.mount(host);
        }
        showKeys(copilotBlock.isCopilot());
    }

    function renderKeys() {
        const rows = KEY_PROVIDERS.map((p) => `
            <div class="mb-3">
                <label for="pwa-key-${esc(p.key)}" class="block text-xs font-medium text-gray-300 mb-1">
                    ${esc(p.label)} <span class="text-gray-400 font-normal">— ${esc(p.where)}</span>
                </label>
                <input id="pwa-key-${esc(p.key)}" type="password" autocomplete="off" spellcheck="false" data-provider="${esc(p.key)}"
                    class="w-full px-3 py-2 text-sm bg-zinc-900 text-gray-100 placeholder-gray-500 border border-zinc-600 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500" />
                <input id="pwa-endpoint-${esc(p.key)}" type="url" autocomplete="off" spellcheck="false" data-endpoint="${esc(p.key)}"
                    placeholder="${esc(p.url)}" title="${esc(t('keys.endpoint'))}" aria-label="${esc(p.label)} — ${esc(t('keys.endpoint'))}"
                    class="w-full mt-1 px-3 py-1 text-xs font-mono bg-zinc-900 text-gray-300 placeholder-gray-600 border border-zinc-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500" />
            </div>
        `).join('');

        return `
            ${header('keys.title')}
            <div class="mb-4" data-pwa-copilot></div>
            <div data-pwa-keyfields>
                <p class="text-sm text-gray-300 mb-2">${esc(t('keys.intro'))}</p>
                <p class="text-xs text-gray-400 mb-1">${esc(t('keys.where'))}</p>
                <p class="text-xs text-gray-400 mb-4">${esc(t('keys.endpointHint'))}</p>
                <div class="max-h-64 overflow-y-auto pr-1 mb-2">${rows}</div>
            </div>
            <p class="text-xs mb-3 min-h-[1em]" data-pwa-keys-msg></p>
            <div class="flex justify-between items-center">
                <button data-pwa-action="back" data-from="keys"
                    class="px-4 py-2 text-sm font-medium text-gray-300 bg-zinc-700/60 hover:bg-zinc-700 rounded-md transition">
                    ${esc(t('back'))}
                </button>
                <div class="flex gap-2">
                    ${cancelBtn()}
                    <button data-pwa-action="next" data-from="keys"
                        class="px-4 py-2 text-sm font-medium text-gray-300 bg-zinc-700/60 hover:bg-zinc-700 rounded-md transition">
                        ${esc(t('keys.skip'))}
                    </button>
                    <button data-pwa-action="save-keys"
                        class="px-4 py-2 text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white rounded-md transition">
                        ${esc(t('keys.save'))}
                    </button>
                </div>
            </div>
        `;
    }

    function renderInstall() {
        const installed = isInstalled();
        const canInstall = !!deferredPrompt && !installed;

        const body = `
            <p class="text-sm text-gray-300 mb-3">${esc(t('install.desc'))}</p>
            <p class="text-xs text-gray-400 mb-5">${esc(t('install.note'))}</p>
            ${installed ? `
                <div class="bg-green-500/15 border border-green-500/40 rounded-lg p-3 mb-4 text-sm text-green-300 text-center font-medium">
                    ${esc(t('install.already'))}
                </div>
            ` : ''}
        `;

        const primaryBtn = installed
            ? `<button data-pwa-action="finish"
                    class="px-4 py-2 text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white rounded-md transition">
                    ${esc(t('install.done'))}
                </button>`
            : `<button data-pwa-action="install"
                    class="px-4 py-2 text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white rounded-md transition disabled:opacity-50 disabled:cursor-not-allowed"
                    ${canInstall ? '' : 'disabled'}>
                    ${esc(t('install.btn'))}
                </button>`;

        return `
            ${header('install.title')}
            ${body}
            <div class="flex justify-between">
                <button data-pwa-action="back" data-from="install"
                    class="px-4 py-2 text-sm font-medium text-gray-300 bg-zinc-700/60 hover:bg-zinc-700 rounded-md transition">
                    ${esc(t('back'))}
                </button>
                <div class="flex gap-2">
                    ${installed ? '' : `<button data-pwa-action="finish"
                        class="px-4 py-2 text-sm font-medium text-gray-300 bg-zinc-700/60 hover:bg-zinc-700 rounded-md transition">
                        ${esc(t('install.skip'))}
                    </button>`}
                    ${primaryBtn}
                </div>
            </div>
        `;
    }

    // iOS Safari: simple, single-screen overlay (no wizard). Mirrors the
    // original UX — Share → Add to Home Screen. Uses the wizard's language
    // strings so it still respects whatever language the app i18n already set.
    function showIOSOverlay() {
        const overlay = document.createElement('div');
        overlay.id = 'pwa-install-overlay';
        overlay.className = 'fixed inset-0 z-[1000] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm';
        overlay.innerHTML = `
            <div class="bg-zinc-800 rounded-2xl shadow-2xl max-w-md w-full p-6 sm:p-7">
                <div class="flex items-start gap-4 mb-4">
                    <img src="assets/images/icon-192.png" alt="" class="w-14 h-14 rounded-xl shadow-sm flex-shrink-0" />
                    <div class="flex-1 min-w-0">
                        <h2 class="text-lg font-semibold text-gray-100">${esc(t('welcome.title'))}</h2>
                    </div>
                    <button data-pwa-action="close" aria-label="${esc(t('close'))}"
                        class="text-gray-400 hover:text-gray-200 flex-shrink-0">
                        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
                    </button>
                </div>
                <div class="bg-blue-500/15 border border-blue-500/40 rounded-lg p-3 mb-4 text-sm text-blue-100">
                    <p class="font-medium mb-1">${esc(t('install.iosTitle'))}:</p>
                    <ol class="list-decimal list-inside space-y-0.5 text-blue-200">
                        <li>${esc(t('install.iosStep1'))}</li>
                        <li>${esc(t('install.iosStep2'))}</li>
                    </ol>
                </div>
                <div class="flex justify-end">
                    <button data-pwa-action="finish"
                        class="px-4 py-2 text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white rounded-md transition">
                        ${esc(t('install.done'))}
                    </button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);
        overlay.addEventListener('click', (e) => {
            const action = e.target.closest('[data-pwa-action]')?.dataset.pwaAction;
            if (action === 'finish' || action === 'close' || e.target === overlay) {
                dismissForever();
                overlay.remove();
            }
        });
    }

    // ---- action handler -------------------------------------------
    async function handleAction(e) {
        const target = e.target.closest('[data-pwa-action]');
        if (!target) return;
        const action = target.dataset.pwaAction;

        if (action === 'lang') {
            setLang(target.dataset.lang);
            render();
            return;
        }
        if (action === 'next') {
            const from = target.dataset.from;
            if      (from === 'lang')    wizardState.step = 'welcome';
            else if (from === 'welcome') wizardState.step = 'folder';
            else if (from === 'folder')  wizardState.step = SHOW_KEYS_STEP ? 'keys' : 'install';
            else if (from === 'keys')    wizardState.step = 'install';
            render();
            return;
        }
        if (action === 'back') {
            const from = target.dataset.from;
            if      (from === 'welcome') wizardState.step = 'lang';
            else if (from === 'folder')  wizardState.step = 'welcome';
            else if (from === 'keys')    wizardState.step = 'folder';
            else if (from === 'install') wizardState.step = SHOW_KEYS_STEP ? 'keys' : 'folder';
            render();
            return;
        }
        if (action === 'copy-cmd') {
            const cmd = target.dataset.cmd || '';
            let ok = false;
            // navigator.clipboard exists only in a secure context. localhost
            // qualifies, but a container reached over the LAN at
            // http://192.168.x.x:8080 does not -- and that is a normal way to
            // run this. Fall back to the execCommand trick there rather than
            // silently doing nothing.
            try {
                if (navigator.clipboard && window.isSecureContext) {
                    await navigator.clipboard.writeText(cmd);
                    ok = true;
                }
            } catch (e) { /* fall through to the fallback */ }
            if (!ok) {
                try {
                    const ta = document.createElement('textarea');
                    ta.value = cmd;
                    ta.setAttribute('readonly', '');
                    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
                    document.body.appendChild(ta);
                    ta.select();
                    ok = document.execCommand('copy');
                    ta.remove();
                } catch (e) { ok = false; }
            }
            // Confirm on the button itself. Re-rendering the step would rebuild
            // the card and lose the feedback immediately, so touch only this
            // label; the text is restored whether or not the copy worked, so a
            // failure leaves the button usable (and the <pre> is select-all).
            if (ok) {
                const original = target.textContent;
                target.textContent = t('folder.runnerCopied');
                setTimeout(() => { target.textContent = original; }, 1500);
            }
            return;
        }
        if (action === 'set-path') {
            const input = target.closest('[data-pwa-content]')?.querySelector('[data-pwa-path]');
            const res = window.localFs.runnerShell.checkPath(input?.value, wizardState.rootName);
            wizardState.pathInput = input?.value ?? '';
            wizardState.pathError = res.error || null;
            if (res.path) {
                window.localFs.runnerShell.savePath(res.path);
                wizardState.editPath = false;
                wizardState.pathInput = null;
            }
            render();
            if (res.error) document.querySelector('[data-pwa-path]')?.focus();
            return;
        }
        if (action === 'change-path') {
            wizardState.editPath = true;
            wizardState.pathError = null;
            render();
            return;
        }
        if (action === 'pick-folder' || action === 'use-folder-anyway') {
            try {
                let handle;
                if (action === 'use-folder-anyway') {
                    handle = wizardState.suspect?.handle;
                    if (!handle) return;
                } else {
                    handle = await window.showDirectoryPicker({ mode: 'readwrite' });
                    // Check BEFORE writing anything: the wizard always creates
                    // python/ inside the chosen folder, so choosing the runner
                    // folder itself nests a second runner in python/python.
                    // The browser gives the folder's name and contents, never
                    // its path, so those are what can be checked.
                    const why = await runnerFolderReasons(handle);
                    if (why.length) {
                        wizardState.suspect = { handle, why };
                        render();
                        return;
                    }
                }
                wizardState.suspect = null;
                wizardState.venvReady = false;
                wizardState.rootHandle = handle;
                wizardState.rootName   = handle.name;
                // A new folder: its path is asked afresh (a saved one for a
                // folder of another name no longer applies, see savedPath).
                wizardState.editPath = false;
                wizardState.pathError = null;
                wizardState.pathInput = null;
                await saveRootHandle(handle);
                // Auto-create the standard subdirectories the rest of the
                // app expects: `skills/` (folder-backed Skills) and
                // `outputs/` (skill-generated documents). Idempotent.
                if (window.localFs && typeof window.localFs.ensureStandardSubdirs === 'function') {
                    try {
                        await window.localFs.ensureStandardSubdirs(handle);
                    } catch (e) {
                        console.warn('[wizard] could not pre-create standard subdirs:', e);
                    }
                }
                // Install the local Python runner into <this folder>/python/.
                // Doing it HERE is what makes compiled workflows work at all: a
                // page cannot learn this folder's absolute path, so it could
                // never tell setup.py where to install, and the editor writes
                // packages to python/scripts/ under this same handle. Writing
                // the runner here makes both halves address one folder by
                // construction. The venv step still needs a terminal; the
                // Setup item in the workflow editor prints that command.
                wizardState.folderId = await window.localFs?.ensureFolderId?.(handle) || null;
                if (window.localFs && typeof window.localFs.deployRunner === 'function') {
                    try {
                        wizardState.runner = await window.localFs.deployRunner(handle);
                    } catch (e) {
                        console.warn('[wizard] could not deploy the python runner:', e);
                        wizardState.runner = { written: [], skipped: [], error: e?.message || String(e) };
                    }
                }
                render();
            } catch (err) {
                if (err && err.name !== 'AbortError') console.warn('[wizard] pick-folder failed:', err);
            }
            return;
        }
        if (action === 'save-keys') {
            const msgEl = e.currentTarget?.querySelector('[data-pwa-keys-msg]');
            if (msgEl) msgEl.textContent = '…';

            // GitHub Copilot chosen: save that (and a pasted token); no provider keys.
            // Back to provider keys after Copilot was saved: un-choose it, then the keys below.
            if (copilotBlock && (copilotBlock.isCopilot() || copilotBlock.s.chosen)) {
                const res = await copilotBlock.save();
                if (!res.ok) { if (msgEl) msgEl.textContent = ''; return; }
                if (copilotBlock.isCopilot()) {
                    if (msgEl) msgEl.textContent = t('keys.saved');
                    setTimeout(() => { wizardState.step = 'install'; render(); }, 400);
                    return;
                }
            }

            // Per provider: a key, an entry point, or both. Empty endpoint
            // keeps the row's seeded vendor link.
            const pending = [];
            let badUrl = false;
            KEY_PROVIDERS.forEach((p) => {
                const keyEl = document.getElementById(`pwa-key-${p.key}`);
                const urlEl = document.getElementById(`pwa-endpoint-${p.key}`);
                const changes = {};
                const k = (keyEl && keyEl.value || '').trim();
                const u = (urlEl && urlEl.value || '').trim().replace(/\/+$/, '');
                if (k) changes.api_key = k;
                if (u) {
                    if (!/^https?:\/\/\S+$/i.test(u)) badUrl = true;
                    changes.base_url = u;
                }
                if (Object.keys(changes).length) pending.push({ provider_key: p.key, changes });
            });
            if (badUrl) {
                if (msgEl) msgEl.textContent = t('keys.badEndpoint');
                return;
            }

            if (!pending.length) {
                wizardState.step = 'install';
                render();
                return;
            }

            const base = (window.APP_CONFIG && window.APP_CONFIG.API_BASE_URL) || '/gpt/backend/api/v1';
            let token = '';
            try { token = window.localStorage.getItem('token') || ''; } catch {}

            // saveLLMProvider is a full upsert -- it 400s without a `model`
            // and otherwise overwrites the row's other columns wholesale. The
            // container already seeded every provider with a working model /
            // base_url / etc., so read each row back first and send it
            // straight through with only api_key replaced, instead of
            // clobbering the seeded config down to just the key.
            let ok = true;
            try {
                const results = await Promise.all(pending.map(async ({ provider_key, changes }) => {
                    try {
                        const getRes = await fetch(`${base}/admin/llm-settings/${encodeURIComponent(provider_key)}`, {
                            headers: { 'Authorization': `Bearer ${token}` },
                        });
                        if (!getRes.ok) return { ok: false };
                        const got = await getRes.json();
                        const provider = got && got.provider;
                        if (!provider) return { ok: false };

                        const putRes = await fetch(`${base}/admin/llm-settings`, {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'Authorization': `Bearer ${token}`,
                            },
                            body: JSON.stringify({ ...provider, ...changes }),
                        });
                        return { ok: putRes.ok };
                    } catch {
                        return { ok: false };
                    }
                }));
                ok = results.every((r) => r && r.ok);
            } catch {
                ok = false;
            }

            if (msgEl) msgEl.textContent = ok ? t('keys.saved') : t('keys.failed');
            setTimeout(() => { wizardState.step = 'install'; render(); }, ok ? 400 : 1600);
            return;
        }
        if (action === 'install') {
            if (!deferredPrompt) return;
            try {
                deferredPrompt.prompt();
                const choice = await deferredPrompt.userChoice;
                if (!choice || choice.outcome !== 'accepted') setSnoozed();
                // 'appinstalled' handler removes the overlay on success.
            } catch (err) {
                console.warn('[wizard] install prompt failed:', err);
            } finally {
                deferredPrompt = null;
            }
            return;
        }
        if (action === 'finish' || action === 'close') {
            dismissForever();
            document.getElementById('pwa-install-overlay')?.remove();
            return;
        }
    }

    // ---- HTML escape ----------------------------------------------
    function esc(s) {
        return String(s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    // ---- entry ----------------------------------------------------
    function maybeShow() {
        // A guest of a shared workflow (collab-guest.js) installs and sets up nothing.
        if (window.APP_CONFIG && window.APP_CONFIG.GPT_EDITION === 'guest') return;
        // isInstalled() suppresses the INSTALL nag, which is right for the
        // hosted app. In a self-hosted edition the same overlay carries the
        // folder / runner / API-key setup, and someone who installed the PWA
        // first still needs all of it — so only the explicit never-flag applies.
        if (!TEST_MODE && !isOnboardingEdition() && isInstalled()) return;
        if (isSnoozed()) return;

        loadStoredLang();

        // iOS Safari stays simple — single-screen "Share → Add to Home Screen"
        // overlay, no wizard. FSA isn't supported there anyway, so the folder
        // step would be moot.
        if (isIOSSafari()) {
            showIOSOverlay();
            return;
        }

        wizardState = { step: 'lang', rootHandle: null, rootName: null };
        render();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(maybeShow, SHOW_DELAY_MS));
    } else {
        setTimeout(maybeShow, SHOW_DELAY_MS);
    }
})();
