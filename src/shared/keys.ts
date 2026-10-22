// Keys for services that aren't connectors (Connectors page → Keys, `services/keys.ts`): one place for every key
// Stitch holds, so anything in the app that needs one uses the same — VoiceStudio's translators, its gated Hugging
// Face downloads and its AI providers read them from Stitch (`services/voicestudio/shared.ts voiceStudioKeyEnv`)
// instead of asking for their own. The Hugging Face token and the Civitai key keep their own channels (`hf:*`,
// `civitai:*`); AI providers' keys are their connectors'.

export type ServiceKeyId = 'deepl' | 'microsoft-translator'

export interface ServiceKeyDef {
  id: ServiceKeyId
  name: string
  /** Two-letter badge + gradient (like the connector catalog's). */
  mono: string
  hue: [string, string]
  blurb: string
  /** What in Stitch uses it. */
  uses: string
  keyLabel: string
  placeholder: string
  /** Optional endpoint (a proxy, a self-hosted gateway…). */
  baseUrlHelp: string
  defaultBaseUrl: string
  docs: string
}

export const SERVICE_KEYS: ServiceKeyDef[] = [
  {
    id: 'deepl',
    name: 'DeepL',
    mono: 'DL',
    hue: ['#312b47', '#6d65b8'],
    blurb: 'High-quality machine translation (500 000 characters a month free).',
    uses: 'Translating dubs in VoiceStudio',
    keyLabel: 'API key',
    placeholder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx:fx',
    baseUrlHelp: 'Leave empty: free keys (ending in :fx) use api-free.deepl.com, paid ones api.deepl.com.',
    defaultBaseUrl: '',
    docs: 'https://www.deepl.com/your-account/keys'
  },
  {
    id: 'microsoft-translator',
    name: 'Microsoft Translator',
    mono: 'MS',
    hue: ['#6d65b8', '#312b47'],
    blurb: 'Azure AI Translator (a global resource; 2 million characters a month free).',
    uses: 'Translating dubs in VoiceStudio',
    keyLabel: 'Key',
    placeholder: 'Your Translator resource key',
    baseUrlHelp: 'Leave empty for api.cognitive.microsofttranslator.com.',
    defaultBaseUrl: 'https://api.cognitive.microsofttranslator.com',
    docs: 'https://portal.azure.com/#create/Microsoft.CognitiveServicesTextTranslation'
  }
]

export interface ServiceKeyStatus {
  id: ServiceKeyId
  hasKey: boolean
  baseUrl?: string
}

/** DeepL's endpoint for a key: the custom one, else free (":fx") or paid. */
export function deeplBase(key: string, custom?: string): string {
  return (custom?.trim() || (key.trim().endsWith(':fx') ? 'https://api-free.deepl.com/v2' : 'https://api.deepl.com/v2')).replace(/\/+$/, '')
}
