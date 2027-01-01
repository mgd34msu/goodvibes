import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from 'lucide-react';
import { whyNotDone } from '@goodvibes/client-runtime';
import { placeBefore, usePlaceState } from '../lib/page-state.ts';
import {
  layoutOf,
  pageAt,
  PdfPages,
  placeWords,
  selectFromEmptyPlaces,
  wantsFor,
  wordsWidthOf,
  zoomsFor,
  type PagePicture,
  type PageWant,
  type Part,
  type PdfWords,
  type ReadPdf,
} from '../lib/pdf-pages.ts';
import type { ShownPdf } from '../lib/pdf-viewer-state.ts';
import { useIsConnected } from './AttachedPicture.tsx';
import '../styles/pdf.css';

/** What was read of a file stays while its message or its mail is on the page. */
const read = new WeakMap<object, ReadPdf>();

function readOf(file: object): ReadPdf {
  const known = read.get(file) ?? { words: new Map() };
  read.set(file, known);
  return known;
}

const PageOfPdf = memo(function PageOfPdf({ number, width, height, picture, part, words, wordsWidth, problem, onShow }: {
  readonly number: number;
  readonly width: number;
  readonly height: number;
  readonly picture: PagePicture | undefined;
  readonly part: PagePicture | undefined;
  readonly words: readonly PdfWords[] | undefined;
  readonly wordsWidth: number;
  readonly problem: string | undefined;
  /** While the pages are only shown with the passkey. */
  readonly onShow: (() => void) | undefined;
}) {
  const layer = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (layer.current && words) placeWords(layer.current, words, wordsWidth);
  }, [words, wordsWidth]);
  const scale = part?.part ? width / part.width : 1;
  return (
    <section className="gv-pdf-page" aria-label={`Page ${number}`} style={{ width, height }}>
      {picture && <img src={picture.url} alt="" draggable={false} style={{ width, height }} />}
      {part?.part && (
        <img
          src={part.url}
          alt=""
          draggable={false}
          style={{ left: part.part.x * scale, top: part.part.y * scale, width: part.part.width * scale, height: part.part.height * scale }}
        />
      )}
      {problem !== undefined && <p className="gv-pdf-problem">{whyNotDone("This page can't be shown here", problem)}</p>}
      {onShow && !picture && problem === undefined && (
        <p className="gv-pdf-problem">
          Over this connection, the pages are only shown with your passkey. <button type="button" className="gv-btn" onClick={onShow}>Show them</button>
        </p>
      )}
      <div ref={layer} className="gv-pdf-words" style={{ width: wordsWidth, height: wordsWidth * height / width, transform: `scale(${width / wordsWidth})` }} />
    </section>
  );
});

/** What can be seen of the box with the pages, in its own pixels; on a phone the page around it can be enlarged. */
function seenOf(box: HTMLElement): Part {
  const place = box.getBoundingClientRect();
  const screen = window.visualViewport;
  const [left, top] = [screen?.offsetLeft ?? 0, screen?.offsetTop ?? 0];
  const [right, bottom] = [left + (screen?.width ?? window.innerWidth), top + (screen?.height ?? window.innerHeight)];
  const [x, y] = [Math.max(place.left, left), Math.max(place.top, top)];
  return {
    x: x - place.left + box.scrollLeft,
    y: y - place.top + box.scrollTop,
    width: Math.min(place.left + box.clientWidth, right) - x,
    height: Math.min(place.top + box.clientHeight, bottom) - y,
  };
}

/** Where a page begins in a box with this room: it stands in the middle, or at the left when it is wider. */
const leftOf = (width: number, room: number): number => Math.max(0, (room - width) / 2);

/** The pages of a PDF below each other, with their text to be selected and searched. */
export function PdfViewer({ id, name, file, ask }: ShownPdf) {
  const [pdf] = useState(() => new PdfPages(readOf(file)));
  const version = useSyncExternalStore(pdf.subscribe, pdf.getVersion, pdf.getVersion);
  const isConnected = useIsConnected();
  const [room, setRoom] = useState(0);
  const zoomName = `pdf.zoom ${id}`;
  const [zoom, setZoom] = usePlaceState(zoomName, 1);
  const [current, setCurrent] = useState(1);
  const box = useRef<HTMLDivElement | null>(null);
  /** What stands in the middle of the box: a page, and which point of it, in parts of its width and height. */
  const place = useRef({ page: 1, across: 0.5, down: 0, isAtTop: true });

  const newestAsk = useRef(ask);
  newestAsk.current = ask;
  const canAsk = ask !== undefined && isConnected;
  const showIt = useCallback((): void => {
    if (newestAsk.current) pdf.press(newestAsk.current.byPress());
  }, [pdf]);
  // With a press, unless it was open when the app was loaded again
  const isOpening = useRef(placeBefore(zoomName) === undefined);
  useEffect(() => {
    if (!canAsk) return undefined;
    if (isOpening.current) showIt();
    isOpening.current = false;
    pdf.connect((question, signal) => newestAsk.current?.quietly(question, signal) ?? Promise.reject(new Error('there is no connection.')));
    return () => pdf.connect(undefined);
  }, [canAsk, pdf]);
  useEffect(() => () => pdf.close(), [pdf]);

  const { sizes } = pdf.read;
  const layout = useMemo(() => (sizes && room > 0 ? layoutOf(sizes, room, zoom) : undefined), [sizes, room, zoom]);
  const zooms = useMemo(() => zoomsFor(sizes ?? [], room), [sizes, room]);

  const look = useCallback((): void => {
    const shown = box.current;
    if (!shown || !layout) return;
    const middle = pageAt(layout, shown.scrollTop + shown.clientHeight / 2);
    const middleWidth = layout.widths[middle - 1]!;
    place.current = {
      page: middle,
      across: (shown.scrollLeft + shown.clientWidth / 2 - leftOf(middleWidth, shown.clientWidth)) / middleWidth,
      down: (shown.scrollTop + shown.clientHeight / 2 - layout.tops[middle - 1]!) / layout.heights[middle - 1]!,
      isAtTop: shown.scrollTop <= 0,
    };
    setCurrent(middle);
    const seen = seenOf(shown);
    if (seen.width <= 0 || seen.height <= 0) {
      pdf.want([], [middle, middle]);
      return;
    }
    const [first, last] = [pageAt(layout, seen.y), pageAt(layout, seen.y + seen.height)];
    const density = window.devicePixelRatio * (window.visualViewport?.scale ?? 1);
    const wants: PageWant[] = [];
    for (let page = first; page <= last; page += 1) {
      const [width, height, start] = [layout.widths[page - 1]!, layout.heights[page - 1]!, layout.tops[page - 1]!];
      const [left, from] = [Math.max(0, seen.x - leftOf(width, shown.clientWidth)), Math.max(0, seen.y - start)];
      const inView = { x: left, y: from, width: Math.min(width, left + seen.width) - left, height: Math.min(height, seen.y + seen.height - start) - from };
      wants.push(...wantsFor(page, width, height, density, inView));
    }
    for (const page of [last + 1, first - 1]) {
      if (page >= 1 && page <= layout.widths.length) wants.push(...wantsFor(page, layout.widths[page - 1]!, layout.heights[page - 1]!, density, undefined));
    }
    pdf.want(wants, [first, last]);
  }, [pdf, layout]);

  useLayoutEffect(() => {
    const shown = box.current;
    if (!shown) return undefined;
    const measure = (): void => setRoom(shown.clientWidth);
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(shown);
    return () => watcher.disconnect();
  }, []);

  useEffect(() => (box.current ? selectFromEmptyPlaces(box.current) : undefined), []);

  // The same place stays in view when the pages become larger or smaller.
  useLayoutEffect(() => {
    const shown = box.current;
    if (!shown || !layout) return;
    const { page, across, down, isAtTop } = place.current;
    const width = layout.widths[page - 1]!;
    shown.scrollTop = isAtTop ? 0 : layout.tops[page - 1]! + down * layout.heights[page - 1]! - shown.clientHeight / 2;
    shown.scrollLeft = leftOf(width, shown.clientWidth) + across * width - shown.clientWidth / 2;
    look();
  }, [layout, look]);

  useEffect(() => {
    let frame = 0;
    const soon = (): void => {
      if (frame === 0) frame = requestAnimationFrame(() => { frame = 0; look(); });
    };
    const screen = window.visualViewport;
    // Whatever scrolls, in the box or around it.
    window.addEventListener('scroll', soon, { capture: true, passive: true });
    window.addEventListener('resize', soon);
    screen?.addEventListener('resize', soon);
    screen?.addEventListener('scroll', soon);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', soon, { capture: true });
      window.removeEventListener('resize', soon);
      screen?.removeEventListener('resize', soon);
      screen?.removeEventListener('scroll', soon);
    };
  }, [look]);

  const pages = useMemo(() => layout?.widths.map((width, i) => (
    <PageOfPdf
      key={i}
      number={i + 1}
      width={width}
      height={layout.heights[i]!}
      picture={pdf.pictures.get(i + 1)}
      part={pdf.parts.get(i + 1)}
      words={pdf.read.words.get(i + 1)}
      wordsWidth={wordsWidthOf(sizes?.[i]?.[0] ?? 0)}
      problem={pdf.problems.get(i + 1)}
      onShow={pdf.waits ? showIt : undefined}
    />
  )), [pdf, layout, version]);

  if (pdf.problem !== undefined) {
    return <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>{whyNotDone("This PDF can't be shown here", pdf.problem)}</div>;
  }
  const count = sizes?.length;
  const goTo = (page: number): void => {
    if (box.current && layout) box.current.scrollTop = page === 1 ? 0 : layout.tops[page - 1]!;
  };
  const [smaller, larger] = [zooms.findLast((one) => one < zoom), zooms.find((one) => one > zoom)];
  return (
    <div className="gv-dest-stack" style={{ gap: 8 }}>
      {pdf.waits && count === undefined && (
        <div className="gv-row-wrap" role="status" style={{ fontSize: 12 }}>
          <span>Over this connection, this PDF is only shown with your passkey.</span>
          <button type="button" className="gv-btn" onClick={showIt}>Show it</button>
        </div>
      )}
      <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 6 }}>
        <div className="gv-row" style={{ gap: 6 }}>
          <button type="button" className="gv-btn" aria-label="Previous PDF page" disabled={current <= 1} onClick={() => goTo(current - 1)}>
            <ChevronLeft size={12} /> Prev
          </button>
          <span className="gv-pill gv-mono">{count !== undefined ? `Page ${current} of ${count}` : pdf.waits ? 'Not opened' : 'Opening…'}</span>
          <button type="button" className="gv-btn" aria-label="Next PDF page" disabled={current >= (count ?? 1)} onClick={() => goTo(current + 1)}>
            Next <ChevronRight size={12} />
          </button>
        </div>
        <div className="gv-row" style={{ gap: 6 }}>
          <button type="button" className="gv-btn" aria-label="Zoom out PDF" disabled={smaller === undefined} onClick={() => setZoom(smaller ?? zoom)}>
            <ZoomOut size={12} />
          </button>
          <span className="gv-pill gv-mono">{Math.round(zoom * 100)}%</span>
          <button type="button" className="gv-btn" aria-label="Zoom in PDF" disabled={larger === undefined} onClick={() => setZoom(larger ?? zoom)}>
            <ZoomIn size={12} />
          </button>
        </div>
      </div>
      <div ref={box} className="gv-pdf-pages" data-testid="pdf-pages" tabIndex={0} role="region" aria-label={name}>
        {pages}
      </div>
    </div>
  );
}
