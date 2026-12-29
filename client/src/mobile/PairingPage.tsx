import { Camera, ChevronDown, Laptop, LoaderCircle, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { BrandMark } from '@/components/layout/BrandMark.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Surface } from '@/components/ui/surface.js';
import type { MobileView } from './start.js';

const steps = [['computer', Laptop], ['scan', Camera], ['verify', ShieldCheck]] as const;

type Props = { state: Exclude<MobileView, { kind: 'ready' }>; retry: () => void };

export function PairingPage({ state, retry }: Props) {
  const { t } = useTranslation('mobile');
  const connecting = state.kind === 'preparing' || state.kind === 'connecting';
  const waiting = connecting || state.kind === 'confirm';
  const canResume = 'canResume' in state && state.canResume;
  const action = canResume ? 'useSaved' : state.kind === 'readTimeout' ? 'retryRead' : state.kind === 'otherTab' ? 'resumeHere' : null;
  return <main className="mobile-pairing">
    <BrandMark />
    <div aria-live="polite" aria-atomic="true">
      <h1 className="flex items-center gap-3">
        {connecting && <LoaderCircle size={24} className="shrink-0 motion-safe:animate-spin" aria-hidden />}
        {t(`headings.${state.kind}`)}
      </h1>
      {state.kind === 'confirm' && <Surface className="mobile-code" role="img"
        aria-label={t('matchingCode', { code: state.code.split('').join(' ') })}>{state.code}</Surface>}
      <p className="mobile-status">{t(canResume ? 'savedAccess' : `messages.${state.kind}`)}</p>
    </div>
    {state.kind === 'confirm' && <p className="mobile-reminder">{t(state.replacing ? 'replaceNotice' : 'bookmarkHint')}</p>}
    {action ? <Button className="mt-4 min-h-11"
      onClick={state.kind === 'otherTab' ? () => location.reload() : retry}>
      {t(action)}
    </Button> : !waiting && <>
      <Surface as="ol" className="mobile-steps">
        {steps.map(([name, Icon]) => <li key={name}>
          <Icon aria-hidden="true" size={22} />
          <div>
            <h2>{t(`steps.${name}.title`)}</h2>
            <p>{t(`steps.${name}.body`)}</p>
          </div>
        </li>)}
      </Surface>
      <p className="mobile-reminder">{t('rePair')}</p>
      <Disclosure className="mobile-help">
        <DisclosureTrigger>{t('privateTitle')}<ChevronDown aria-hidden="true" size={17} /></DisclosureTrigger>
        <p>{t('privateDescription')}</p>
      </Disclosure>
    </>}
  </main>;
}
