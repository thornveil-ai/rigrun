package detect

import "testing"

func TestParamParse_Gemma4(t *testing.T) {
	cases := map[string]float64{"gemma4:12b": 12, "gemma4:26b": 26, "gemma4:31b": 31, "qwen:9b": 9, "foo:15b": 15, "foo:20b": 20}
	for n, want := range cases {
		if got := extractParamCount(n); got != want {
			t.Errorf("extractParamCount(%q)=%v want %v", n, got, want)
		}
		b, _ := GetModelSizeFromName(n)
		if b != want {
			t.Errorf("GetModelSizeFromName(%q)=%v want %v", n, b, want)
		}
	}
	// VRAM estimate for 12b must be > the old 6000 default
	if v := EstimateModelVRAM("gemma4:12b"); v <= 6000 {
		t.Errorf("EstimateModelVRAM(gemma4:12b)=%d, expected a real 12B estimate > 6000", v)
	}
}
