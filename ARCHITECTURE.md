# JotChat PWA Architecture / Архитектура JotChat PWA

[🇬🇧 English](#english) | [🇷🇺 Русский](#русский)

---

<a name="english"></a>
## 🇬🇧 English

**JotChat** is a serverless, offline-first Progressive Web App (PWA) messenger built with Vanilla JS, Web Crypto API, and IndexedDB. It uses personal cloud storage providers (Yandex Disk, Dropbox, GitHub) solely as a temporary transit buffer (Dead-Drop) with end-to-end encryption (E2EE).

### 1. Core Architectural Principles

1. **Zero-Server Design:** The application consists entirely of static files hosted on GitHub Pages or run locally—no dedicated backend or database server is required.
2. **Transit Buffer (7-Day TTL):** Cloud storage acts as a temporary drop-box rather than a permanent archive. Encrypted envelopes older than 7 days are automatically purged from the cloud `inbox/`, while full chat history and media persist locally in the device's `IndexedDB`.
3. **Cross-Cloud Federation:** Each user configures their own cloud storage for receiving messages. Credentials and public keys are shared via a compact QR business card (`JOTCHAT_CARD:...`), allowing a Yandex Disk user to seamlessly message a Dropbox or GitHub user.
4. **Channel Isolation (`inboxPath`):** Generating a new business card creates a unique randomized subfolder `inbox/ch_<hex>`, isolating incoming traffic per contact, while copies of outgoing messages (`self-copy`) are routed to `inbox/self`.

### 2. Directory Structure

```text
jotchat-pwa/
├── index.html                  # Entry point, two-pane Telegram-style UI & modals
├── manifest.json               # PWA manifest (standalone mode, icons, theme colors)
├── sw.js                       # Service Worker (offline asset cache, network-only for cloud APIs)
├── ARCHITECTURE.md             # Bilingual architecture & cryptography documentation
│
├── css/
│   └── chat.css                # Responsive layout (light & dark themes)
│
├── js/
│   ├── app.js                  # UI controller, screen routing, QR scanner, OAuth handlers
│   │
│   ├── core/                   # Isolated core layer (no DOM or network dependencies)
│   │   ├── crypto.js           # Web Crypto API: ECDH P-256, ECDSA P-256, AES-256-GCM
│   │   ├── db.js               # IndexedDB wrapper (profile, contacts, chats, messages, media, processed)
│   │   ├── protocol.js         # Envelope packing, compact v2 cards & v2 secret key export
│   │   └── utils.js            # WebP image compression, rich inline text rendering, file hashing
│   │
│   ├── transport/              # Pluggable cloud storage adapters
│   │   ├── drivers.js          # Yandex Disk API, Dropbox API (PKCE), and GitHub API (ETag) drivers
│   │   └── sync-manager.js     # Delivery orchestrator, 4-thread polling pool & 7-day TTL cleanup
│   │
│   └── lib/
│       └── qrcode.js           # Zero-dependency offline SVG QR code generator
│
└── assets/
    └── icons/
        └── icon.svg            # Vector application icon
```

### 3. Cryptography & Anti-Spoofing (Digital Signatures)

JotChat implements hybrid asymmetric cryptography using the browser's native **Web Crypto API**. Upon profile creation, two independent key pairs are generated on the `NIST P-256` elliptic curve:

1. **Encryption Keys (`ECDH P-256`):**
   * `encPubKey` — Public key shared in the QR card and hub directory (`users/`).
   * `encPrivJwk` — Private key stored exclusively in the user's local `IndexedDB`.
2. **Digital Signature Keys (`ECDSA P-256`):**
   * `signPubKey` — Public verification key.
   * `signPrivJwk` — Private signing key.

#### Why Digital Signatures Are Essential
Because a recipient's `encPubKey` is public, anyone holding their business card could encrypt a message and forge the `"from"` field inside the payload. Digital signatures cryptographically bind every message to its true author.

#### Signing & Sealing (`sealEnvelope`)
1. **Payload Construction:** The client builds the inner JSON payload (`id`, `from`, `to`, `text`, `attachments`, `sentAt`).
2. **ECDSA Signing:** The sender signs the serialized message string with their private signing key:
   ```text
   signature = ECDSA_Sign(signPrivJwk, SHA256(JSON.stringify(innerMessage)))
   ```
3. **Bundling:** The message, signature, and sender's public verification key are combined into `{ msg, sig, senderSignPub }`.
4. **Sealed Sender Encryption:**
   * A fresh ephemeral `ECDH` key pair is generated per message to provide *Forward Secrecy*.
   * A shared **AES-256-GCM** key is derived from the ephemeral private key and the recipient's `encPubKey`.
   * The bundle is encrypted with a random 96-bit `iv`. The outer envelope (`{ v, toHint, ephemeralPubKey, iv, ciphertext }`) leaks neither the sender's identity nor the plaintext.

#### Verification Upon Receipt (`unsealEnvelope`)
1. The recipient decrypts `ciphertext` using `encPrivJwk` to extract `{ msg, sig, senderSignPub }`.
2. **Key Pinning (Trust On First Use):**
   * If `msg.from` already exists in local `contacts`, the client uses the **locally pinned** `contact.signPubKey` (ignoring the key inside the envelope to prevent MitM key substitution).
   * For a first-time sender within a shared hub, the key is cross-checked against `users/<nick>.json`.
3. **Cryptographic Verification:**
   ```text
   isValid = ECDSA_Verify(expectedSignPub, sig, SHA256(JSON.stringify(msg)))
   ```
   * Modifying even a single bit of the text, attachment, timestamp, or `from` address invalidates the signature (`isValid === false`).
   * Verified messages display a lock badge (`🔒`) in the chat bubble.

### 4. Message Lifecycle

* **Sending (`Sync.sendMessage`):** Immediately renders the message locally (`Optimistic UI` with `sending` status), offloads WebP media to the `media` store, and uploads two encrypted envelopes: one to `<recipient.hub.inboxPath>` and a `self-copy` to `inbox/self` for multi-device sync.
* **Polling & Cleanup (`Sync.pollInbox`):** Polls `inbox/` every **5 seconds** when active (and **30 seconds** in the background), deduplicates filenames via the `processed` store, downloads new envelopes using a **4-thread parallel pool**, and purges cloud files older than **7 days** every 6 hours.

### 5. Local Database Schema (`IndexedDB: JotChatLocalDB`)

| Store | `keyPath` | Description |
| :--- | :--- | :--- |
| **`profile`** | `id` (`'me'`) | User address, `ECDH` & `ECDSA` key pairs, `myHub` and `publicHub` configs |
| **`contacts`** | `addr` | Address book: display names, pinned public keys, cloud credentials & `inboxPath` |
| **`chats`** | `chatId` | Conversation list metadata (last message preview, timestamp, `unreadCount`) |
| **`messages`** | `id` (index: `by_chat`) | Persistent local message history and delivery statuses (`sending`, `sent`, `error`, `received`) |
| **`media`** | `hash` | Compressed `WebP` images and binary attachments |
| **`processed`** | `fileId` | Deduplication log of already fetched cloud envelope IDs |

---

<a name="русский"></a>
## 🇷🇺 Русский

**JotChat** — автономный бессерверный мессенджер (PWA), работающий полностью на стороне клиента (Vanilla JS + Web Crypto API + IndexedDB) и использующий персональные облачные хранилища (Яндекс Диск, Dropbox, GitHub) исключительно как временный транзитный буфер (Dead-Drop) со сквозным шифрованием (E2EE).

### 1. Базовые принципы архитектуры

1. **Zero-Server (Отсутствие бэкенда):** Приложение состоит исключительно из статических файлов, которые размещаются на GitHub Pages или запускаются локально без выделенного сервера и внешней БД.
2. **Транзитный буфер (TTL = 7 дней):** Облако работает как временный почтовый ящик, а не архив. Зашифрованные конверты старше 7 дней автоматически удаляются из облачной папки `inbox/`, а вся постоянная переписка и медиафайлы хранятся локально в `IndexedDB` устройства.
3. **Межоблачная федерация:** Каждый пользователь выбирает своё облако для приёма входящих сообщений. Реквизиты доступа и публичные ключи передаются в компактной QR-визитке (`JOTCHAT_CARD:...`), что позволяет пользователю Яндекс Диска свободно переписываться с пользователем Dropbox или GitHub.
4. **Изоляция каналов (`inboxPath`):** При генерации новой визитки создаётся случайная подпапка `inbox/ch_<hex>`, изолирующая входящие от разных собеседников, а копии собственных исходящих сообщений (`self-copy`) складываются в `inbox/self`.

### 2. Структура каталогов

```text
jotchat-pwa/
├── index.html                  # Точка входа, каркас двухпанельного UI и модальные окна
├── manifest.json               # Манифест PWA (standalone-режим, иконки, цвета темы)
├── sw.js                       # Service Worker (оффлайн-кэш статики, bypass для облачных API)
├── ARCHITECTURE.md             # Двуязычная документация архитектуры и протокола
│
├── css/
│   └── chat.css                # Адаптивная вёрстка в стиле Telegram (светлая / тёмная тема)
│
├── js/
│   ├── app.js                  # Контроллер UI, роутинг экранов, QR-сканер, OAuth-перехватчики
│   │
│   ├── core/                   # Изолированное ядро (не зависит от DOM и сетевых протоколов)
│   │   ├── crypto.js           # Web Crypto API: ECDH P-256, ECDSA P-256, AES-256-GCM
│   │   ├── db.js               # Обёртка над IndexedDB (profile, contacts, chats, messages, media, processed)
│   │   ├── protocol.js         # Упаковка конвертов, компактные визитки v2 и экспорт ключей v2
│   │   └── utils.js            # Сжатие фото в WebP, рендер разметки, хеширование файлов
│   │
│   ├── transport/              # Слой облачных провайдеров (паттерн Адаптер)
│   │   ├── drivers.js          # Драйверы Яндекс Диск API, Dropbox API (PKCE), GitHub API (ETag)
│   │   └── sync-manager.js     # Оркестратор доставки, опроса (пул в 4 потока) и очистки TTL 7 дней
│   │
│   └── lib/
│       └── qrcode.js           # Автономный оффлайн-генератор QR-кодов в SVG
│
└── assets/
└── icons/          └── icon.svg            # Векторная иконка приложения
```

** 3. Криптография и защита от подделки сообщений (Цифровые подписи) **
В JotChat используется гибридная асимметричная криптография на базе встроенного в браузер

** Web Crypto API **. При создании профиля генерируются **две независимые пары ключей** на эллиптической кривой NIST P-256:

1.  ** Ключи шифрования (ECDH P-256): **
    
    *   encPubKey — публичный ключ (передаётся в визитке и каталоге users/).
        
    *   encPrivJwk — приватный ключ (хранится только в локальном IndexedDB пользователя).
        
2.  ** Ключи цифровой подписи (ECDSA P-256): **
    
    *   signPubKey — публичный ключ проверки подписи.
        
    *   signPrivJwk — приватный ключ создания подписи.
        

** 3. Криптография и защита от подделки сообщений (Цифровые подписи) ** В JotChat используется гибридная асимметричная
криптография на базе встроенного в браузер

** Web Crypto API **. При создании профиля генерируются две независимые пары ключей на эллиптической кривой NIST P-256:

** Ключи шифрования (ECDH P-256): **

encPubKey — публичный ключ (передаётся в визитке и каталоге users/).

encPrivJwk — приватный ключ (хранится только в локальном IndexedDB пользователя).

** Ключи цифровой подписи (ECDSA P-256): **

signPubKey — публичный ключ проверки подписи.

signPrivJwk — приватный ключ создания подписи.

З ачем нужна цифровая подпись? Поскольку публичный ключ шифрования encPubKey получателя известен всем, у кого есть его визитка,
злоумышленник без проверки подписи мог бы зашифровать письмо ключом получателя и подделать внутри поле "from". Цифровая подпись
криптографически подтверждает авторство каждого сообщения.Подпись и упаковка при отправке (sealEnvelope)

** Формирование полезной нагрузки: ** Клиент собирает внутренний JSON сообщения (id, from, to, text, attachments, sentAt).

signature = ECDSA_Sign(signPrivJwk, SHA256(JSON.stringify(innerMessage)))

** Упаковка связки: ** Внутри шифруемого контейнера объединяются само сообщение, его подпись и публичный ключ подписи отправителя:
{ msg, sig, senderSignPub }.

** Сквозное шифрование (Sealed Sender): **

Для каждого сообщения генерируется одноразовая (эфемерная) пара ключей ECDH (обеспечивает Forward Secrecy).

На основе эфемерного приватного ключа и encPubKey получателя выводится общий симметричный ключ AES-256-GCM.

Связка шифруется этим ключом со случайным 96-битным вектором iv. Внешний конверт ({ v, toHint, ephemeralPubKey, iv, ciphertext })
не раскрывает ни отправителя, ни содержимое.

** Проверка подлинности при получении (unsealEnvelope) **

Получатель расшифровывает ciphertext своим приватным ключом encPrivJwk и извлекает { msg, sig, senderSignPub }.

Закрепление ключей (Trust On First Use / Pinning):

Если отправитель (msg.from) уже есть в локальной адресной книге contacts, клиент берёт закреплённый ранее ключ contact.signPubKey
из IndexedDB (игнорируя ключ из конверта для защиты от подмены при атаке MitM).

Если это первое сообщение от нового собеседника в общем хабе, ключ сверяется с реестром users/.json.

isValid = ECDSA_Verify(expectedSignPub, sig, SHA256(JSON.stringify(msg)))

Изменение хотя бы одного байта текста, вложения, времени или поля from делает подпись недействительной (isValid === false).

Подтверждённые сообщения отмечаются значком замка (🔒) в пузыре диалога.

** 4. Жизненный цикл сообщения **

** Отправка (Sync.sendMessage):** Мгновенно отрисовывает сообщение в интерфейсе (Optimistic UI со статусом sending), выносит
тяжёлые фото в таблицу media и отправляет два зашифрованных конверта: один в , а второй (self-copy) — в inbox/self для
синхронизации между вашими устройствами.

** Получение и очистка (Sync.pollInbox): ** Опрашивает inbox/ каждые 5 секунд при активной вкладке (и каждые 30 секунд в фоне),
фильтрует дубликаты через журнал processed, скачивает новые файлы пулом в 4 потока и каждые 6 часов удаляет из облака конверты
старше 7 дней.

** 5. Схема локальной базы данных

**З ачем нужна цифровая подпись?** Поскольку публичный ключ шифрования encPubKey получателя известен всем, у кого есть его визитка, злоумышленник без проверки подписи мог бы зашифровать письмо ключом получателя и подделать внутри поле "from". Цифровая подпись криптографически подтверждает авторство каждого сообщения.**Подпись и упаковка при отправке (sealEnvelope)**

1.  ** Формирование полезной нагрузки: ** Клиент собирает внутренний JSON сообщения (id, from, to, text, attachments, sentAt).
    
2.  signature = ECDSA\_Sign(signPrivJwk, SHA256(JSON.stringify(innerMessage)))
    
3.  ** Упаковка связки: ** Внутри шифруемого контейнера объединяются само сообщение, его подпись и публичный ключ подписи отправителя: { msg, sig, senderSignPub }.
    
4.  ** Сквозное шифрование (Sealed Sender): **
    
    *   Для каждого сообщения генерируется одноразовая (эфемерная) пара ключей ECDH (обеспечивает _Forward Secrecy_).
        
    *   На основе эфемерного приватного ключа и encPubKey получателя выводится общий симметричный ключ **AES-256-GCM**.
        
    *   Связка шифруется этим ключом со случайным 96-битным вектором iv. Внешний конверт ({ v, toHint, ephemeralPubKey, iv, ciphertext }) не раскрывает ни отправителя, ни содержимое.
        

** Проверка подлинности при получении (unsealEnvelope) **

1.  Получатель расшифровывает ciphertext своим приватным ключом encPrivJwk и извлекает { msg, sig, senderSignPub }.
    
2.  **Закрепление ключей (Trust On First Use / Pinning):**
    
    *   Если отправитель (msg.from) уже есть в локальной адресной книге contacts, клиент берёт **закреплённый ранее** ключ contact.signPubKey из IndexedDB (игнорируя ключ из конверта для защиты от подмены при атаке _MitM_).
        
    *   Если это первое сообщение от нового собеседника в общем хабе, ключ сверяется с реестром users/.json.
        
3.  isValid = ECDSA\_Verify(expectedSignPub, sig, SHA256(JSON.stringify(msg)))
    
    *   Изменение хотя бы одного байта текста, вложения, времени или поля from делает подпись недействительной (isValid === false).
        
    *   Подтверждённые сообщения отмечаются значком замка (🔒) в пузыре диалога.
        

** 4\. Жизненный цикл сообщения **

*   ** Отправка (Sync.sendMessage):** Мгновенно отрисовывает сообщение в интерфейсе (Optimistic UI со статусом sending), выносит тяжёлые фото в таблицу media и отправляет два зашифрованных конверта: один в , а второй (self-copy) — в inbox/self для синхронизации между вашими устройствами.
    
*   ** Получение и очистка (Sync.pollInbox): ** Опрашивает inbox/ каждые **5 секунд** при активной вкладке (и каждые **30 секунд** в фоне), фильтрует дубликаты через журнал processed, скачивает новые файлы **пулом в 4 потока** и каждые 6 часов удаляет из облака конверты старше **7 дней**.
    

** 5\. Схема локальной базы данных 
| Store | `keyPath` | Description |
| :--- | :--- | :--- |
| **`profile`** | `id` (`'me'`) | User address, `ECDH` & `ECDSA` key pairs, `myHub` and `publicHub` configs |
| **`contacts`** | `addr` | Address book: display names, pinned public keys, cloud credentials & `inboxPath` |
| **`chats`** | `chatId` | Conversation list metadata (last message preview, timestamp, `unreadCount`) |
| **`messages`** | `id` (index: `by_chat`) | Persistent local message history and delivery statuses (`sending`, `sent`, `error`, `received`) |
| **`media`** | `hash` | Compressed `WebP` images and binary attachments |
| **`processed`** | `fileId` | Deduplication log of already fetched cloud envelope IDs |
