/**
 * @fileoverview Unit tests for shared region grammar helpers, bounds comparators,
 * Ensembl coordinate-descriptor parsing, and clipping/padding notice builders.
 * @module tests/tools/region-grammar.test
 */

import { describe, expect, it } from 'vitest';
import {
  clippedRegionNotice,
  compareDigitStrings,
  flankPaddingNotice,
  isMitochondrionAlias,
  isReversed,
  isZeroEnd,
  leadingChromosome,
  mentionsInOrder,
  mitochondrionMessage,
  mitochondrionRecovery,
  parseEnsemblCoordDesc,
  parseRegion,
  resolveAssembly,
  reversedMessage,
  zeroEndMessage,
} from '@/mcp-server/tools/region-grammar.js';

describe('region-grammar characterization (existing transformations)', () => {
  it('parses bare, species-prefixed, dotted-chr, ..-separated, leading-zero, and stranded regions', () => {
    expect(parseRegion('13:32315086-32400268')).toEqual({
      chromosome: '13',
      region: '13:32315086-32400268',
      start: '32315086',
      end: '32400268',
    });
    expect(parseRegion('homo_sapiens:MT:00-040:-1')).toEqual({
      species: 'homo_sapiens',
      chromosome: 'MT',
      region: 'MT:00-040:-1',
      start: '0',
      end: '40',
    });
    expect(parseRegion('GL000220.1:100..200:1')).toEqual({
      chromosome: 'GL000220.1',
      region: 'GL000220.1:100..200:1',
      start: '100',
      end: '200',
    });
    expect(parseRegion('MT:16000')).toBeUndefined();
    expect(parseRegion('MT:1,000-2,000')).toBeUndefined();
    expect(parseRegion('MT:-5-10')).toBeUndefined();
  });

  it('detects reversed coordinates including values past Number.MAX_SAFE_INTEGER', () => {
    const rev = parseRegion('17:200-100')!;
    expect(isReversed(rev)).toBe(true);
    expect(reversedMessage('17:200-100', rev)).toBe(
      'Region 17:200-100 is reversed: start 200 is greater than its end 100.',
    );
    expect(isReversed(parseRegion('17:100-100')!)).toBe(false);
    expect(isReversed(parseRegion('17:99999999999999999999-99999999999999999998')!)).toBe(true);
    expect(isReversed(parseRegion('17:99999999999999999998-99999999999999999999')!)).toBe(false);
  });

  it('preserves mentionsInOrder, leadingChromosome, isMitochondrionAlias, and mitochondrionMessage', () => {
    expect(mentionsInOrder('Invalid requested region 13:abc', 'invalid', 'region')).toBe(true);
    expect(mentionsInOrder('region is\ninvalid', 'invalid', 'region')).toBe(false);
    expect(leadingChromosome('chrM:100-100/T')).toBe('chrM');
    expect(leadingChromosome('MT')).toBe('MT');
    expect(isMitochondrionAlias('chrM')).toBe(true);
    expect(isMitochondrionAlias('CHRM')).toBe(true);
    expect(isMitochondrionAlias('M')).toBe(true);
    expect(isMitochondrionAlias('m')).toBe(true);
    expect(isMitochondrionAlias('MT')).toBe(false);
    expect(isMitochondrionAlias('chrMT')).toBe(false);
    expect(
      mitochondrionMessage('chrM:100-100/T', 'chrM', 'homo_sapiens', { kind: 'named', name: 'MT' }),
    ).toContain('Name it MT (MT:100-100/T).');
    expect(
      mitochondrionMessage('chrM:1-10', 'chrM', 'plasmodium_falciparum', { kind: 'unknown' }),
    ).toContain('ensembl_lookup_gene');
  });
});

describe('region-grammar bounds, descriptor parsing, and notices (issue #77)', () => {
  it('identifies zero-end regions on both sides of the rule', () => {
    for (const input of ['MT:0-0', 'MT:00-00', 'MT:0..0', 'homo_sapiens:MT:0-0:-1']) {
      const parsed = parseRegion(input)!;
      expect(parsed).toBeDefined();
      expect(isZeroEnd(parsed)).toBe(true);
    }
    // Hand-constructed ParsedRegion with unstripped leading zeros still triggers isZeroEnd.
    expect(isZeroEnd({ chromosome: 'MT', region: 'MT:0-00', start: '0', end: '00' })).toBe(true);
    for (const input of ['MT:0-1', 'MT:0-40', 'MT:1-1', 'MT:00-001']) {
      expect(isZeroEnd(parseRegion(input)!)).toBe(false);
    }
    expect(zeroEndMessage('MT:0-0')).toContain('MT:0-0');
    expect(zeroEndMessage('MT:0-0')).toContain('1-based');
  });

  it('compares digit strings accurately past Number.MAX_SAFE_INTEGER with leading zeros', () => {
    expect(compareDigitStrings('0', '0')).toBe(0);
    expect(compareDigitStrings('000', '0')).toBe(0);
    expect(compareDigitStrings('0016569', '16569')).toBe(0);
    expect(compareDigitStrings('16569', '16570')).toBe(-1);
    expect(compareDigitStrings('16570', '16569')).toBe(1);
    expect(compareDigitStrings('99999999999999999998', '99999999999999999999')).toBe(-1);
    expect(compareDigitStrings('99999999999999999999', '99999999999999999998')).toBe(1);
    expect(compareDigitStrings('99999999999999999999', '16569')).toBe(1);
  });

  it('parses Ensembl coordinate descriptors including negative starts and colons in name', () => {
    expect(parseEnsemblCoordDesc('chromosome:GRCh38:MT:1:40:1')).toEqual({
      assemblyName: 'GRCh38',
      name: 'MT',
      start: 1,
      end: 40,
      strand: 1,
    });
    expect(parseEnsemblCoordDesc('chromosome:GRCh38:MT:-423:647:1')).toEqual({
      assemblyName: 'GRCh38',
      name: 'MT',
      start: -423,
      end: 647,
      strand: 1,
    });
    expect(parseEnsemblCoordDesc('chromosome:GRCh38:MT:-4:5:-1')).toEqual({
      assemblyName: 'GRCh38',
      name: 'MT',
      start: -4,
      end: 5,
      strand: -1,
    });
    expect(parseEnsemblCoordDesc('chromosome:GRCh38:MT:15956:17023:-1')).toEqual({
      assemblyName: 'GRCh38',
      name: 'MT',
      start: 15956,
      end: 17023,
      strand: -1,
    });
    expect(parseEnsemblCoordDesc('scaffold:Asm1:weird:name:10:20:0')).toEqual({
      assemblyName: 'Asm1',
      name: 'weird:name',
      start: 10,
      end: 20,
      strand: 0,
    });
  });

  it('returns undefined for non-descriptors and invalid fields in parseEnsemblCoordDesc', () => {
    for (const bad of [
      '',
      'ENST00000380152',
      'chromosome:GRCh38:13',
      'chromosome:GRCh38:MT:1:40:2',
      'chromosome:GRCh38:MT:abc:40:1',
      'chromosome:GRCh38:MT:1:xyz:1',
      ':GRCh38:MT:1:40:1',
      'chromosome::MT:1:40:1',
      'chromosome:GRCh38::1:40:1',
      'chromosome:GRCh38:MT:1:99999999999999999999:1',
    ]) {
      expect(parseEnsemblCoordDesc(bad)).toBeUndefined();
    }
  });

  it('formats clippedRegionNotice with and without regionLength', () => {
    const startOnly = clippedRegionNotice({
      chromosome: 'MT',
      requestedStart: '0',
      requestedEnd: '40',
      effectiveStart: 1,
      effectiveEnd: 40,
    });
    expect(startOnly).toBe(
      'Ensembl clipped requested region MT:0-40 to MT:1-40 using 1-based coordinates.',
    );

    const endClipped = clippedRegionNotice({
      chromosome: 'MT',
      requestedStart: '16560',
      requestedEnd: '16600',
      effectiveStart: 16560,
      effectiveEnd: 16569,
      regionLength: 16569,
    });
    expect(endClipped).toBe(
      'Ensembl clipped requested region MT:16560-16600 to MT:16560-16569 using 1-based coordinates (MT length is 16,569 bp).',
    );
  });

  it('formats flankPaddingNotice for leading, trailing, combined, singular, and zero counts', () => {
    expect(flankPaddingNotice({ chromosome: 'MT', leadingN: 0, trailingN: 0 })).toBeUndefined();

    expect(
      flankPaddingNotice({ chromosome: 'MT', leadingN: 0, trailingN: 5, regionLength: 16569 }),
    ).toBe(
      'Flank expansion extended past the bounds of MT (MT length is 16,569 bp): 5 returned bases are N padding (5 trailing N), included in length.',
    );

    expect(flankPaddingNotice({ chromosome: 'MT', leadingN: 424, trailingN: 0 })).toBe(
      'Flank expansion extended past the bounds of MT: 424 returned bases are N padding (424 leading N), included in length.',
    );

    expect(
      flankPaddingNotice({ chromosome: 'MT', leadingN: 3, trailingN: 5, regionLength: 16569 }),
    ).toBe(
      'Flank expansion extended past the bounds of MT (MT length is 16,569 bp): 8 returned bases are N padding (3 leading N and 5 trailing N), included in length.',
    );

    expect(flankPaddingNotice({ chromosome: 'MT', leadingN: 1, trailingN: 0 })).toBe(
      'Flank expansion extended past the bounds of MT: 1 returned base is N padding (1 leading N), included in length.',
    );
  });

  describe('linear-time scanner/comparator timing (5k -> 320k)', () => {
    function cpuMicros(fn: () => void, batch: number): number {
      let least = Number.POSITIVE_INFINITY;
      for (let rep = 0; rep < 5; rep++) {
        const start = process.threadCpuUsage();
        for (let i = 0; i < batch; i++) fn();
        const used = process.threadCpuUsage(start);
        least = Math.min(least, (used.user + used.system) / batch);
      }
      return least;
    }

    const SHAPES = [
      [
        'long leading zeros in compareDigitStrings',
        (n: number) => () => compareDigitStrings(`${'0'.repeat(n)}1`, '1'),
      ],
      [
        'long colons in parseEnsemblCoordDesc',
        (n: number) => () => parseEnsemblCoordDesc(`chromosome:GRCh38:${'a:'.repeat(n / 2)}1:10:1`),
      ],
      [
        'line-break shape §1 x in parseEnsemblCoordDesc',
        (n: number) => () => parseEnsemblCoordDesc(`${'§1 x'.repeat(n / 4)}\ny`),
      ],
      [
        'line-break shape CRLF in parseEnsemblCoordDesc',
        (n: number) => () => parseEnsemblCoordDesc('  \r\n'.repeat(n / 4)),
      ],
    ] as const;

    it.each(SHAPES)('stays linear over %s', { timeout: 0 }, (_label, make) => {
      const base = 5_000;
      const max = 320_000;
      const smallFn = make(base);
      const largeFn = make(max);
      cpuMicros(smallFn, 64); // warm-up
      let growth = Number.POSITIVE_INFINITY;
      let largeCost = 0;
      for (let pair = 0; pair < 3; pair++) {
        const small = cpuMicros(smallFn, 64);
        largeCost = cpuMicros(largeFn, 2);
        growth = Math.min(growth, largeCost / Math.max(small, 1));
      }
      // 64x input growth: linear stays near 64x (allow 4x slack = 256); quadratic nears 4096x.
      expect(growth).toBeLessThan(256);
      expect(largeCost).toBeLessThan(100_000);
    });
  });
});

describe('assembly names (issue #100)', () => {
  /** As `/info/assembly/{species}` lists them (Ensembl 116). */
  const HUMAN = {
    defaultName: 'GRCh38',
    versions: ['GRCh38', 'GRCh37', 'NCBI36', 'NCBI35', 'NCBI34'],
  };
  const MOUSE = { defaultName: 'GRCm39', versions: ['GRCm39', 'GRCm38', 'NCBIM37'] };
  const FISH = { defaultName: 'GRCz11', versions: ['GRCz11', 'GRCz10', 'Zv9'] };
  const CHICKEN = {
    defaultName: 'bGalGal1.mat.broiler.GRCg7b',
    versions: ['bGalGal1.mat.broiler.GRCg7b'],
  };
  const UCSC = (from: string, to: string) =>
    `Read assembly ${from} as ${to}, the Ensembl name for the same chromosome coordinates.`;
  const PATCH = (from: string, to: string) =>
    `Read assembly ${from} as ${to}: a patch release keeps the chromosome coordinates of its assembly.`;

  it.each([
    ['GRCh37', HUMAN, '7', { kind: 'other', name: 'GRCh37' }],
    ['grch37', HUMAN, '7', { kind: 'other', name: 'GRCh37' }],
    ['NcBi36', HUMAN, '7', { kind: 'other', name: 'NCBI36' }],
    ['GRCh37', HUMAN, 'MT', { kind: 'other', name: 'GRCh37' }],
    ['GRCh38', HUMAN, '7', { kind: 'default', name: 'GRCh38' }],
    ['grch38', HUMAN, 'chrM', { kind: 'default', name: 'GRCh38' }],
    ['grcm38', MOUSE, '11', { kind: 'other', name: 'GRCm38' }],
    [
      'BGALGAL1.MAT.BROILER.GRCG7B',
      CHICKEN,
      '1',
      { kind: 'default', name: 'bGalGal1.mat.broiler.GRCg7b' },
    ],
  ] as const)('reads %s as listed, in any case, with no notice', (requested, names, chr, want) => {
    expect(resolveAssembly(requested, names, 'a_species', chr)).toEqual(want);
  });

  it.each([
    ['hg19', '7', { kind: 'other', name: 'GRCh37', notice: UCSC('hg19', 'GRCh37') }],
    ['HG19', 'chr7', { kind: 'other', name: 'GRCh37', notice: UCSC('HG19', 'GRCh37') }],
    ['hg19', undefined, { kind: 'other', name: 'GRCh37', notice: UCSC('hg19', 'GRCh37') }],
    ['hg38', '7', { kind: 'default', name: 'GRCh38', notice: UCSC('hg38', 'GRCh38') }],
    // hg38's chrM is the rCRS, GRCh38's MT: only hg19 is refused with the mitochondrion.
    ['hg38', 'chrM', { kind: 'default', name: 'GRCh38', notice: UCSC('hg38', 'GRCh38') }],
    ['GRCh37.p13', '7', { kind: 'other', name: 'GRCh37', notice: PATCH('GRCh37.p13', 'GRCh37') }],
    [
      'grch38.P14',
      'MT',
      { kind: 'default', name: 'GRCh38', notice: PATCH('grch38.P14', 'GRCh38') },
    ],
  ] as const)('reads %s (chromosome %s) with a notice', (requested, chr, want) => {
    expect(resolveAssembly(requested, HUMAN, 'homo_sapiens', chr)).toEqual(want);
  });

  it.each(['chrM', 'CHRM', 'M', 'm', 'MT', 'mt', 'chrMT'])(
    'refuses hg19 with the mitochondrion %s, whose hg19 sequence is not GRCh37 MT',
    (chr) => {
      expect(resolveAssembly('hg19', HUMAN, 'homo_sapiens', chr)).toEqual({
        kind: 'invalid',
        message: `Assembly hg19 cannot be read for ${chr}: hg19's chrM (16,571 bp) is a different mitochondrial sequence from GRCh37's MT (16,569 bp, the rCRS), so hg19 chrM positions name other bases there.`,
      });
    },
  );

  it.each([
    ['MM10', '12', 'other', 'GRCm38'],
    ['mm10', 'MT', 'other', 'GRCm38'],
    ['mM39', '12', 'default', 'GRCm39'],
    ['mm39', 'MT', 'default', 'GRCm39'],
  ])('reads %s on mouse chromosome %s', (alias, chr, kind, name) => {
    expect(resolveAssembly(alias, MOUSE, 'mus_musculus', chr)).toEqual({
      kind,
      name,
      notice: UCSC(alias, name),
    });
  });

  it.each([
    ['hG18', HUMAN, 'NCBI36', 'other'],
    ['HG17', HUMAN, 'NCBI35', 'other'],
    ['mm9', MOUSE, 'NCBIM37', 'other'],
    ['DaNrEr11', FISH, 'GRCz11', 'default'],
    ['danRer10', FISH, 'GRCz10', 'other'],
    ['DANRER7', FISH, 'Zv9', 'other'],
  ] as const)('resolves %s only for listed assemblies', (alias, names, name, kind) => {
    expect(resolveAssembly(alias, names, 'species', '1')).toEqual({
      kind,
      name,
      notice: UCSC(alias, name),
    });
    expect(resolveAssembly(alias, CHICKEN, 'gallus_gallus', '1').kind).toBe('invalid');
  });

  it.each(['rn6', 'rn7'])('refuses unlisted %s', (alias) => {
    expect(
      resolveAssembly(
        alias,
        { defaultName: 'GRCr8', versions: ['GRCr8'] },
        'rattus_norvegicus',
        '1',
      ).kind,
    ).toBe('invalid');
  });

  it('only suggests mouse aliases for listed assemblies', () => {
    const only39 = { defaultName: 'GRCm39', versions: ['GRCm39'] };
    expect(resolveAssembly('mm10', only39, 'mus_musculus', '12')).toEqual({
      kind: 'invalid',
      message:
        'Assembly "mm10" is not one Ensembl serves mus_musculus coordinates on. Name one of GRCm39 (the default), or mm39 for GRCm39; a patch suffix such as .p13 is dropped.',
    });
  });

  it.each(['mm10', 'mm39'])('does not suggest or accept %s for human', (alias) => {
    const choice = resolveAssembly(alias, HUMAN, 'homo_sapiens', '1');
    expect(choice).toEqual({
      kind: 'invalid',
      message: `Assembly "${alias}" is not one Ensembl serves homo_sapiens coordinates on. Name one of GRCh38 (the default), GRCh37, NCBI36, NCBI35, NCBI34, or hg19 for GRCh37 and hg38 for GRCh38 and hg18 for NCBI36 and hg17 for NCBI35; a patch suffix such as .p13 is dropped.`,
    });
  });

  it('reads hg19 with a chromosome that only starts like the mitochondrion', () => {
    expect(resolveAssembly('hg19', HUMAN, 'homo_sapiens', 'MTX')).toMatchObject({
      kind: 'other',
      name: 'GRCh37',
    });
  });

  it.each([
    [
      'T2T-CHM13',
      HUMAN,
      'homo_sapiens',
      'Assembly "T2T-CHM13" is not one Ensembl serves homo_sapiens coordinates on. Name one of GRCh38 (the default), GRCh37, NCBI36, NCBI35, NCBI34, or hg19 for GRCh37 and hg38 for GRCh38 and hg18 for NCBI36 and hg17 for NCBI35; a patch suffix such as .p13 is dropped.',
    ],
    [
      'GRCg6a',
      CHICKEN,
      'gallus_gallus',
      'Assembly "GRCg6a" is not one Ensembl serves gallus_gallus coordinates on. Name one of bGalGal1.mat.broiler.GRCg7b (the default); a patch suffix such as .p13 is dropped.',
    ],
    [
      'hg19',
      MOUSE,
      'mus_musculus',
      'Assembly "hg19" is not one Ensembl serves mus_musculus coordinates on. Name one of GRCm39 (the default), GRCm38, NCBIM37, or mm10 for GRCm38 and mm39 for GRCm39 and mm9 for NCBIM37; a patch suffix such as .p13 is dropped.',
    ],
    [
      'GRCh39.p1',
      HUMAN,
      'homo_sapiens',
      'Assembly "GRCh39.p1" is not one Ensembl serves homo_sapiens coordinates on. Name one of GRCh38 (the default), GRCh37, NCBI36, NCBI35, NCBI34, or hg19 for GRCh37 and hg38 for GRCh38 and hg18 for NCBI36 and hg17 for NCBI35; a patch suffix such as .p13 is dropped.',
    ],
  ] as const)(
    'refuses %s, listing what the species takes',
    (requested, names, species, message) => {
      expect(resolveAssembly(requested, names, species, '1')).toEqual({ kind: 'invalid', message });
    },
  );

  it.each(['GRCh37.p', 'GRCh37p13', 'GRCh37.p13x', 'hg19.p13', ' GRCh37'])(
    'refuses %s, which is neither a listed name nor one with a patch suffix',
    (requested) => {
      expect(resolveAssembly(requested, HUMAN, 'homo_sapiens', '7').kind).toBe('invalid');
    },
  );

  it('keeps the default-assembly mitochondrion message and says when another assembly skipped the name lookup', () => {
    expect(
      mitochondrionMessage('chrM:1-10', 'chrM', 'homo_sapiens', { kind: 'named', name: 'MT' }),
    ).toBe(
      'Ensembl does not resolve chrM to the mitochondrion for homo_sapiens: it answers with an unrelated sequence region or none. Name it MT (MT:1-10).',
    );
    expect(
      mitochondrionMessage('chrM:1-10', 'chrM', 'homo_sapiens', { kind: 'unknown' }, 'GRCh37'),
    ).toBe(
      "Ensembl does not resolve chrM to the mitochondrion for homo_sapiens on GRCh37: it answers with an unrelated sequence region or none. Name the mitochondrion as Ensembl does for the species — MT in vertebrates, MtDNA in C. elegans, Mt in Arabidopsis — or take the chromosome ensembl_lookup_gene reports for a mitochondrially encoded gene. Ensembl lists reference region names for the default assembly only, so the mitochondrion's name on GRCh37 was not looked up.",
    );
  });

  /**
   * Dog's ROS_Cfam_1.0 holds no mitochondrion; Plasmodium's is Pf3D7_MIT_v3, a name the
   * recognizer does not read as one. Both list no region named as a mitochondrion.
   */
  it('says when no reference region is named as a mitochondrion, never offering MT, and keeps the generic text when the regions could not be read', () => {
    const hint =
      "The species' assembly may hold no mitochondrial sequence, or name it otherwise: where it holds one, ensembl_lookup_gene reports its name as the chromosome of a mitochondrially encoded gene.";
    const noneNamed = mitochondrionMessage('M:g.100_101insA', 'M', 'canis_lupus_familiaris', {
      kind: 'none_named',
    });
    expect(noneNamed).toBe(
      `Ensembl does not resolve M to the mitochondrion for canis_lupus_familiaris: it answers with an unrelated sequence region or none. None of the reference regions Ensembl lists for canis_lupus_familiaris is named as a mitochondrion (such as MT, Mito, MtDNA, or mitochondrion_genome). ${hint}`,
    );
    expect(noneNamed).not.toContain('in vertebrates');
    expect(mitochondrionRecovery({ kind: 'none_named' })).toEqual({ recovery: { hint } });
    expect(mitochondrionRecovery({ kind: 'named', name: 'MT' })).toBeUndefined();
    expect(mitochondrionRecovery({ kind: 'unknown' })).toBeUndefined();
    expect(mitochondrionMessage('chrM:1-10', 'chrM', 'homo_sapiens', { kind: 'unknown' })).toBe(
      'Ensembl does not resolve chrM to the mitochondrion for homo_sapiens: it answers with an unrelated sequence region or none. Name the mitochondrion as Ensembl does for the species — MT in vertebrates, MtDNA in C. elegans, Mt in Arabidopsis — or take the chromosome ensembl_lookup_gene reports for a mitochondrially encoded gene.',
    );
  });
});
