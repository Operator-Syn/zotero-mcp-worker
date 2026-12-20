import { Hero } from './Hero';
import { HowItReads } from './HowItReads';
import { LibraryDemo } from './LibraryDemo';
import { Masthead } from './Masthead';
import { PaperStack } from './PaperStack';
import { SafetyDemo } from './SafetyDemo';
import { Colophon, Submit } from './Submit';
import { ToolsCited } from './ToolsCited';

/** The whole page, free of the router so it can be rendered anywhere, tests included. */
export function LandingPage() {
  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-[60] focus:bg-paper focus:px-4 focus:py-2"
      >
        Skip to the page
      </a>
      <PaperStack />
      <Masthead />
      <main id="main">
        <Hero />
        <HowItReads />
        <LibraryDemo />
        <SafetyDemo />
        <ToolsCited />
        <Submit />
      </main>
      <Colophon />
    </>
  );
}
