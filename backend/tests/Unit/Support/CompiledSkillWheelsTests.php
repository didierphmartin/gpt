<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Support;

/**
 * Skill-store Task 13, for each compile target (ADK, MAF, NOOA): a compiled package carries each used skill's
 * native wheels (never the browser's) and installs them from its own folder, offline. The using test class
 * names its generator in generatorClass().
 */
trait CompiledSkillWheelsTests
{
    abstract protected static function generatorClass(): string;

    #[\PHPUnit\Framework\Attributes\After]
    public function removeWheelSkillRoots(): void
    {
        DispatcherDemoFixture::removeTempRoots();
    }

    private function wheelPackage(string|\Closure $skillsRoot, string $mode = 'modular', ?string $second = null): array
    {
        $gen = DispatcherDemoFixture::generator(static::generatorClass(), DispatcherDemoFixture::pdoWithSkill('pdf-report', $second), $skillsRoot);
        return $mode === 'a2a' ? $gen->generateA2A(DispatcherDemoFixture::WORKFLOW_ID) : $gen->generatePackage(DispatcherDemoFixture::WORKFLOW_ID);
    }

    public function testNativeWheelsTravelWithTheSkill(): void
    {
        $root = DispatcherDemoFixture::wheelSkillsRoot();
        foreach (['modular', 'a2a'] as $mode) {
            $files = $this->wheelPackage($root, $mode)['files'];
            $this->assertSame(['skills/pdf-report/.wheels/native/fpdf2-2.8.1-py3-none-any.whl', 'skills/pdf-report/SKILL.md',
                'skills/pdf-report/run.py'], DispatcherDemoFixture::skillPaths($files), $mode);   // never .wheels/pyodide/
            $whl = array_column($files, null, 'path')['skills/pdf-report/.wheels/native/fpdf2-2.8.1-py3-none-any.whl'];
            $this->assertSame("PK\x03\x04\xffnative", base64_decode($whl['code']), $mode);
        }
    }

    public function testTheResolverPicksEachSkillFolder(): void
    {
        $root = DispatcherDemoFixture::wheelSkillsRoot();
        $asked = [];
        $files = $this->wheelPackage(function (string $dir) use ($root, &$asked): ?string {
            $asked[] = $dir;
            return "$root/$dir";
        })['files'];
        $this->assertSame(['pdf-report'], $asked);
        $this->assertContains('skills/pdf-report/.wheels/native/fpdf2-2.8.1-py3-none-any.whl', DispatcherDemoFixture::skillPaths($files));
    }

    public function testASkillTheResolverCannotFindIsAnError(): void
    {
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage('Skill folder "pdf-report" is not available on this server, so it can\'t be packaged.');
        $this->wheelPackage(fn(string $dir): ?string => null);
    }

    /** A package reads its skills from its own skills/ folder, never from the editor's (it may run on another machine). */
    public function testAPackageReadsItsOwnSkillsFolder(): void
    {
        $root = DispatcherDemoFixture::wheelSkillsRoot();
        foreach (['modular', 'a2a'] as $mode) {
            $own = 'SKILLS_DIR = os.environ.get("SYNERGYAI_SKILLS_DIR") or os.path.join(PACKAGE_DIR, "skills")';
            $definers = array_filter($this->wheelPackage($root, $mode)['files'], fn(array $f) => str_contains($f['code'], 'SKILLS_DIR = '));
            $this->assertNotEmpty($definers, $mode);
            foreach ($definers as $f) {
                $at = strrpos($f['code'], "\nSKILLS_DIR = ");
                $this->assertNotFalse($at, $mode . ' ' . $f['path']);
                $this->assertStringStartsWith("\n" . $own, substr($f['code'], $at), $mode . ' ' . $f['path'] . ': the last SKILLS_DIR wins');
            }
        }
    }

    public function testTheProgramInstallsFromTheSkillsOwnWheels(): void
    {
        $code = implode("\n", array_column($this->wheelPackage(DispatcherDemoFixture::wheelSkillsRoot())['files'], 'code'));
        $this->assertStringContainsString('"--no-index", "--find-links"', $code);
        $this->assertStringContainsString('os.path.join(skill_dir, ".wheels", "native")', $code);
    }

    /** A skill with bundled wheels installs offline at its first use: requirements.txt leaves its libraries out. */
    public function testRequirementsLeaveOutTheLibrariesOfASkillWithWheels(): void
    {
        $root = DispatcherDemoFixture::wheelSkillsRoot();
        foreach (['modular', 'a2a'] as $mode) {
            $req = array_column($this->wheelPackage($root, $mode, 'plain-skill')['files'], 'code', 'path')['requirements.txt'];
            $this->assertStringNotContainsString('fpdf2', $req, $mode);
            $this->assertStringContainsString("zz-plain-dep\n", $req, $mode);   // a skill without wheels: as before
        }
    }
}
